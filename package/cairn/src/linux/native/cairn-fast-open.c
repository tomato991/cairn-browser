#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef CAIRN_HOST_VERSION
#define CAIRN_HOST_VERSION "4"
#endif

static const char *non_empty_env(const char *name) {
  const char *val = getenv(name);
  return (val && val[0] != '\0') ? val : NULL;
}

static bool ascii_ieq(const char *a, const char *b) {
  while (*a && *b) {
    char ca = *a++;
    char cb = *b++;
    if (ca >= 'A' && ca <= 'Z') ca += 'a' - 'A';
    if (cb >= 'A' && cb <= 'Z') cb += 'a' - 'A';
    if (ca != cb) return false;
  }
  return *a == '\0' && *b == '\0';
}

__attribute__((noreturn)) static void fallback_exec(int argc, char **argv) {
  const char *node_bin = non_empty_env("CAIRN_NODE_BIN");
  if (!node_bin) node_bin = "/opt/cairn/node/bin/node";
  const char *cli_js = non_empty_env("CAIRN_CLI_JS");
  if (!cli_js) cli_js = "/opt/cairn/lib/out/index.js";

  char **fb = calloc((size_t)argc + 2, sizeof(char *));
  if (!fb) _exit(127);
  fb[0] = (char *)node_bin;
  fb[1] = (char *)cli_js;
  for (int i = 1; i < argc; i++) fb[i + 1] = argv[i];
  fb[argc + 1] = NULL;
  unsetenv("DESKTOP_STARTUP_ID");
  execv(node_bin, fb);
  _exit(127);
}

static bool write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    off += (size_t)n;
  }
  return true;
}

typedef struct {
  char buf[16384];
  size_t pos;
  size_t len;
} line_reader;

static bool read_line(int fd, line_reader *r, char *out, size_t cap) {
  size_t out_len = 0;
  for (;;) {
    while (r->pos < r->len) {
      char c = r->buf[r->pos++];
      if (c == '\n') {
        out[out_len] = '\0';
        return true;
      }
      if (out_len + 1 >= cap) return false;
      out[out_len++] = c;
    }
    r->pos = 0;
    ssize_t n = read(fd, r->buf, sizeof(r->buf));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      return false;
    }
    r->len = (size_t)n;
  }
}

static const char *skip_ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
  return p;
}

static const char *skip_json_string(const char *p) {
  if (*p != '"') return NULL;
  p++;
  while (*p) {
    if (*p == '\\') {
      p++;
      if (!*p) return NULL;
      p++;
    } else if (*p == '"') {
      return p + 1;
    } else {
      p++;
    }
  }
  return NULL;
}

static const char *find_json_key(const char *json, const char *key) {
  size_t klen = strlen(key);
  const char *p = skip_ws(json);
  if (*p != '{') return NULL;
  int depth = 0;
  while (*p) {
    if (*p == '"') {
      const char *end = skip_json_string(p);
      if (!end) return NULL;
      if (depth == 1 && (size_t)(end - p - 2) == klen &&
          memcmp(p + 1, key, klen) == 0) {
        const char *after = skip_ws(end);
        if (*after == ':') return skip_ws(after + 1);
      }
      p = end;
    } else {
      if (*p == '{' || *p == '[') depth++;
      else if (*p == '}' || *p == ']') {
        depth--;
        if (depth <= 0) break;
      }
      p++;
    }
  }
  return NULL;
}

static bool match_json_id(const char *val, char digit) {
  return val && val[0] == digit && (val[1] < '0' || val[1] > '9');
}

static bool extract_json_string(const char *val, char *out, size_t cap) {
  if (!val || *val != '"') return false;
  const char *p = val + 1;
  size_t o = 0;
  while (*p && *p != '"') {
    unsigned char ch = (unsigned char)*p++;
    if (ch == '\\') {
      char esc = *p++;
      if (!esc) return false;
      switch (esc) {
        case '"':
        case '\\':
        case '/':
          ch = (unsigned char)esc;
          break;
        case 'b':
          ch = '\b';
          break;
        case 'f':
          ch = '\f';
          break;
        case 'n':
          ch = '\n';
          break;
        case 'r':
          ch = '\r';
          break;
        case 't':
          ch = '\t';
          break;
        case 'u': {
          unsigned int code = 0;
          for (int i = 0; i < 4; i++) {
            char h = *p++;
            code <<= 4;
            if (h >= '0' && h <= '9') code |= (unsigned int)(h - '0');
            else if (h >= 'a' && h <= 'f') code |= (unsigned int)(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F') code |= (unsigned int)(h - 'A' + 10);
            else return false;
          }
          if (code == 0 || code > 0x7f) return false;
          ch = (unsigned char)code;
          break;
        }
        default:
          return false;
      }
    }
    if (o + 1 >= cap) return false;
    out[o++] = (char)ch;
  }
  if (*p != '"') return false;
  out[o] = '\0';
  return true;
}

typedef struct {
  char *buf;
  size_t cap;
  size_t len;
  bool err;
} json_buf;

static void jb_append(json_buf *jb, const char *s, size_t n) {
  if (jb->err || jb->len + n >= jb->cap) {
    jb->err = true;
    return;
  }
  memcpy(jb->buf + jb->len, s, n);
  jb->len += n;
  jb->buf[jb->len] = '\0';
}

static void jb_str(json_buf *jb, const char *s) { jb_append(jb, s, strlen(s)); }

static void jb_json_str(json_buf *jb, const char *s, size_t n) {
  jb_append(jb, "\"", 1);
  for (size_t i = 0; i < n && !jb->err; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') {
      char esc[2] = {'\\', (char)c};
      jb_append(jb, esc, 2);
    } else if (c < 0x20) {
      char u[7];
      snprintf(u, sizeof(u), "\\u%04x", c);
      jb_append(jb, u, 6);
    } else {
      jb_append(jb, (const char *)&c, 1);
    }
  }
  jb_append(jb, "\"", 1);
}

static bool has_fallback_env(void) {
  static const char *const non_empty_vars[] = {
      "CAIRN_THEME",        "EGO_THEME",         "EGO_CHROME_BIN",
      "CAIRN_CHROME_BIN",   "EGO_CHROME_PROXY",  "CAIRN_CHROME_PROXY",
      "EGO_LINUX_HEADLESS", "CAIRN_LINUX_HEADLESS", "EGO_LINUX_PORT",
      "CAIRN_SHELL",        "CI",                 "NODE_TEST_CONTEXT",
  };
  for (size_t i = 0; i < sizeof(non_empty_vars) / sizeof(non_empty_vars[0]); i++) {
    if (non_empty_env(non_empty_vars[i])) return true;
  }
  static const char *const zero_vars[] = {"CAIRN_FAST_OPEN", "EGO_LINUX", "CAIRN_LINUX"};
  for (size_t i = 0; i < sizeof(zero_vars) / sizeof(zero_vars[0]); i++) {
    const char *v = getenv(zero_vars[i]);
    if (v && strcmp(v, "0") == 0) return true;
  }
  if (!non_empty_env("DISPLAY") && !non_empty_env("WAYLAND_DISPLAY")) return true;
  return false;
}

static bool resolve_socket_path(char *sock_out, size_t sock_cap) {
  char root_buf[512];
  const char *root = non_empty_env("CAIRN_LINUX_STATE_DIR");
  if (!root) root = non_empty_env("EGO_LINUX_STATE_DIR");
  if (!root) {
    const char *cache = non_empty_env("XDG_CACHE_HOME");
    int n;
    if (cache) {
      n = snprintf(root_buf, sizeof(root_buf), "%s/ego-lite/linux", cache);
    } else {
      const char *home = non_empty_env("HOME");
      if (!home) return false;
      n = snprintf(root_buf, sizeof(root_buf), "%s/.cache/ego-lite/linux", home);
    }
    if (n < 0 || (size_t)n >= sizeof(root_buf)) return false;
    root = root_buf;
  }

  char dir_buf[512];
  int dn = snprintf(dir_buf, sizeof(dir_buf), "%s/7a07dcbada7a", root);
  if (dn < 0 || (size_t)dn >= sizeof(dir_buf)) return false;

  struct stat st;
  if (lstat(dir_buf, &st) != 0) return false;
  if (!S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0077) != 0) {
    return false;
  }

  int sn = snprintf(sock_out, sock_cap, "%s/host.sock", dir_buf);
  if (sn < 0 || (size_t)sn >= sock_cap || sn >= 104) return false;
  return true;
}

int main(int argc, char **argv) {
  if (argc < 2 || strcmp(argv[1], "open") != 0) fallback_exec(argc, argv);
  if (has_fallback_env()) fallback_exec(argc, argv);

  int mode = 0; /* 0 = env/auto, 1 = browser, 2 = app */
  bool new_window = false;
  const char *url = NULL;
  for (int i = 2; i < argc; i++) {
    const char *arg = argv[i];
    if (strcmp(arg, "--browser") == 0) {
      if (mode == 2) fallback_exec(argc, argv);
      mode = 1;
    } else if (strcmp(arg, "--app") == 0) {
      if (mode == 1) fallback_exec(argc, argv);
      mode = 2;
    } else if (strcmp(arg, "--new-window") == 0) {
      new_window = true;
    } else if (arg[0] == '-') {
      fallback_exec(argc, argv);
    } else {
      if (url != NULL) fallback_exec(argc, argv);
      url = arg;
    }
  }

  size_t url_len = 0;
  if (url) {
    for (const char *p = url; *p; p++) {
      if ((unsigned char)*p < 0x20) fallback_exec(argc, argv);
      url_len++;
      if (url_len > 2048) fallback_exec(argc, argv);
    }
    while (url_len > 0 && (url[0] == ' ' || url[0] == '\t')) {
      url++;
      url_len--;
    }
    while (url_len > 0 && (url[url_len - 1] == ' ' || url[url_len - 1] == '\t')) {
      url_len--;
    }
    if (url_len == 0) url = NULL;
  }

  char sock_path[128];
  if (!resolve_socket_path(sock_path, sizeof(sock_path))) fallback_exec(argc, argv);

  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) fallback_exec(argc, argv);

  struct timeval tv = {.tv_sec = 1, .tv_usec = 500000};
  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0 ||
      setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) {
    close(fd);
    fallback_exec(argc, argv);
  }

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  memcpy(addr.sun_path, sock_path, strlen(sock_path) + 1);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    fallback_exec(argc, argv);
  }

  static const char hello_req[] = "{\"id\":1,\"method\":\"hello\",\"spaceId\":null,\"args\":[]}\n";
  if (!write_all(fd, hello_req, sizeof(hello_req) - 1)) {
    close(fd);
    fallback_exec(argc, argv);
  }

  line_reader reader = {.pos = 0, .len = 0};
  char line[16384];
  bool hello_ok = false;
  for (int tries = 0; tries < 8; tries++) {
    if (!read_line(fd, &reader, line, sizeof(line))) break;
    if (find_json_key(line, "event") || find_json_key(line, "progress")) continue;
    if (!match_json_id(find_json_key(line, "id"), '1')) break;
    if (find_json_key(line, "error")) break;
    const char *res = find_json_key(line, "result");
    if (!res) break;
    const char *hv = find_json_key(res, "hostVersion");
    const char *hl = find_json_key(res, "headless");
    char ver_buf[64];
    if (extract_json_string(hv, ver_buf, sizeof(ver_buf)) &&
        strcmp(ver_buf, CAIRN_HOST_VERSION) == 0 && hl &&
        strncmp(hl, "false", 5) == 0) {
      hello_ok = true;
    }
    break;
  }
  if (!hello_ok) {
    close(fd);
    fallback_exec(argc, argv);
  }

  const char *mode_str = "auto";
  if (mode == 1) {
    mode_str = "browser";
  } else if (mode == 2) {
    mode_str = "app";
  } else {
    const char *env_mode = non_empty_env("CAIRN_OPEN_MODE");
    if (!env_mode) env_mode = non_empty_env("EGO_OPEN_MODE");
    if (env_mode) {
      if (ascii_ieq(env_mode, "app")) mode_str = "app";
      else if (ascii_ieq(env_mode, "browser")) mode_str = "browser";
    }
  }

  const char *chome = getenv("CAIRN_HOME");
  const char *ehome = getenv("EGO_HOME");
  bool home_disabled = (chome && strcmp(chome, "0") == 0) ||
                       (!chome && ehome && strcmp(ehome, "0") == 0);
  const char *cicon = getenv("CAIRN_WINDOW_ICON");
  bool icon_disabled = (cicon && strcmp(cicon, "0") == 0);
  const char *display = non_empty_env("DISPLAY");
  const char *startup_id = non_empty_env("DESKTOP_STARTUP_ID");

  char req_buf[8192];
  json_buf jb = {.buf = req_buf, .cap = sizeof(req_buf), .len = 0, .err = false};
  jb_str(&jb, "{\"id\":2,\"method\":\"openWindow\",\"spaceId\":null,\"args\":[{");
  if (url) {
    jb_str(&jb, "\"url\":");
    jb_json_str(&jb, url, url_len);
    jb_str(&jb, ",");
  }
  jb_str(&jb, "\"newWindow\":");
  jb_str(&jb, new_window ? "true" : "false");
  jb_str(&jb, ",\"mode\":");
  jb_json_str(&jb, mode_str, strlen(mode_str));
  jb_str(&jb, ",\"homeDisabled\":");
  jb_str(&jb, home_disabled ? "true" : "false");
  jb_str(&jb, ",\"iconDisabled\":");
  jb_str(&jb, icon_disabled ? "true" : "false");
  if (display) {
    jb_str(&jb, ",\"display\":");
    jb_json_str(&jb, display, strlen(display));
  }
  if (startup_id) {
    jb_str(&jb, ",\"startupId\":");
    jb_json_str(&jb, startup_id, strlen(startup_id));
  }
  jb_str(&jb, "}]}\n");

  if (jb.err || !write_all(fd, jb.buf, jb.len)) {
    close(fd);
    fallback_exec(argc, argv);
  }

  for (int tries = 0; tries < 16; tries++) {
    if (!read_line(fd, &reader, line, sizeof(line))) break;
    if (find_json_key(line, "event") || find_json_key(line, "progress")) continue;
    if (!match_json_id(find_json_key(line, "id"), '2')) break;
    if (find_json_key(line, "error")) break;
    const char *res = find_json_key(line, "result");
    if (!res) break;
    const char *uval = find_json_key(res, "url");
    char out_url[4096];
    if (extract_json_string(uval, out_url, sizeof(out_url))) {
      close(fd);
      printf("Opened %s\n", out_url);
      fflush(stdout);
      return 0;
    }
    break;
  }

  close(fd);
  fallback_exec(argc, argv);
}
