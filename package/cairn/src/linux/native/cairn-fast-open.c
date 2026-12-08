#define _POSIX_C_SOURCE 200809L
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC optimize("Os")
#endif

#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef CAIRN_HOST_VERSION
#define CAIRN_HOST_VERSION "4"
#endif

__attribute__((noinline)) static const char *non_empty_env(const char *name) {
  const char *val = getenv(name);
  return (val && val[0] != '\0') ? val : NULL;
}

static const char *env2(const char *a, const char *b) {
  const char *v = non_empty_env(a);
  return v ? v : non_empty_env(b);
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
  if (argc > 1) memcpy(fb + 2, argv + 1, (size_t)(argc - 1) * sizeof(char *));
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

__attribute__((noinline)) static const char *find_json_key(const char *json,
                                                        const char *key) {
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

__attribute__((noinline)) static bool extract_json_string(const char *val,
                                                      char *out, size_t cap) {
  if (!val || *val != '"') return false;
  const char *p = val + 1;
  size_t o = 0;
  while (*p && *p != '"') {
    unsigned char ch = (unsigned char)*p++;
    if (ch == '\\') {
      char esc = *p++;
      if (!esc) return false;
      if (esc == 'u') {
        unsigned int code = 0;
        for (int i = 0; i < 4; i++) {
          unsigned int d = (unsigned char)*p++;
          code <<= 4;
          if (d - '0' <= 9) code |= d - '0';
          else if ((d | 32) - 'a' <= 5) code |= (d | 32) - 'a' + 10;
          else return false;
        }
        if (code == 0 || code > 0x7f) return false;
        ch = (unsigned char)code;
      } else {
        static const char esc_map[] = "\"\"\\\\//b\bf\fn\nr\rt\t";
        const char *m = esc_map;
        while (*m && *m != esc) m += 2;
        if (!*m) return false;
        ch = (unsigned char)m[1];
      }
    }
    if (o + 1 >= cap) return false;
    out[o++] = (char)ch;
  }
  if (*p != '"') return false;
  out[o] = '\0';
  return true;
}

static bool json_str_key(const char *json, const char *key, char *out,
                         size_t cap) {
  return extract_json_string(find_json_key(json, key), out, cap);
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

__attribute__((noinline)) static void jb_str(json_buf *jb, const char *s) {
  jb_append(jb, s, strlen(s));
}

__attribute__((noinline)) static void jb_json_str(json_buf *jb, const char *s,
                                                  size_t n) {
  jb_append(jb, "\"", 1);
  for (size_t i = 0; i < n && !jb->err; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') {
      char esc[2] = {'\\', (char)c};
      jb_append(jb, esc, 2);
    } else if (c < 0x20) {
      static const char hex[] = "0123456789abcdef";
      char u[6] = {'\\', 'u', '0', '0', hex[c >> 4], hex[c & 15]};
      jb_append(jb, u, 6);
    } else {
      jb_append(jb, (const char *)&c, 1);
    }
  }
  jb_append(jb, "\"", 1);
}

__attribute__((noinline)) static void jb_kv_bool(json_buf *jb,
                                                 const char *k, bool v) {
  jb_str(jb, k);
  jb_str(jb, v ? "true" : "false");
}

__attribute__((noinline)) static void jb_kv_str(json_buf *jb, const char *k,
                                                const char *v) {
  jb_str(jb, k);
  jb_json_str(jb, v, strlen(v));
}

static bool any_env_set(const char *list, const char *eq_val) {
  for (const char *p = list; *p; p += strlen(p) + 1) {
    const char *v = getenv(p);
    if (v && (eq_val ? strcmp(v, eq_val) == 0 : *v != '\0')) return true;
  }
  return false;
}

static bool is_boot_url_candidate(const char *url, size_t url_len) {
  static const char prefixes[] = "http://\0https://\0file://\0about:\0";
  for (const char *p = prefixes; *p; p += strlen(p) + 1) {
    size_t plen = strlen(p);
    if (url_len < plen) continue;
    size_t i = 0;
    while (i < plen) {
      char cs = url[i];
      if (cs >= 'A' && cs <= 'Z') cs += 'a' - 'A';
      if (cs != p[i]) break;
      i++;
    }
    if (i == plen) return true;
  }
  return false;
}

static bool has_fallback_env(void) {
  static const char non_empty_vars[] =
      "CAIRN_THEME\0EGO_THEME\0EGO_CHROME_BIN\0CAIRN_CHROME_BIN\0"
      "EGO_CHROME_PROXY\0CAIRN_CHROME_PROXY\0EGO_LINUX_HEADLESS\0"
      "CAIRN_LINUX_HEADLESS\0EGO_LINUX_PORT\0CAIRN_SHELL\0CI\0"
      "NODE_TEST_CONTEXT\0";
  static const char zero_vars[] = "CAIRN_FAST_OPEN\0EGO_LINUX\0CAIRN_LINUX\0";
  return any_env_set(non_empty_vars, NULL) || any_env_set(zero_vars, "0") ||
         (!non_empty_env("DISPLAY") && !non_empty_env("WAYLAND_DISPLAY"));
}

static bool mkdir_p_0700(char *path) {
  for (char *p = path + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      if (mkdir(path, 0700) != 0 && errno != EEXIST) {
        *p = '/';
        return false;
      }
      *p = '/';
    }
  }
  return mkdir(path, 0700) == 0 || errno == EEXIST;
}

static bool validate_host_dir(const char *dir) {
  struct stat st;
  return lstat(dir, &st) == 0 && S_ISDIR(st.st_mode) &&
         st.st_uid == getuid() && (st.st_mode & 0077) == 0;
}

static bool compute_host_dir(char *dir_out, size_t dir_cap) {
  char root_buf[512];
  const char *root = env2("CAIRN_LINUX_STATE_DIR", "EGO_LINUX_STATE_DIR");
  if (!root) {
    const char *cache = non_empty_env("XDG_CACHE_HOME");
    const char *base = cache ? cache : non_empty_env("HOME");
    if (!base) return false;
    int n = snprintf(root_buf, sizeof(root_buf), "%s%s/ego-lite/linux", base,
                     cache ? "" : "/.cache");
    if (n < 0 || (size_t)n >= sizeof(root_buf)) return false;
    root = root_buf;
  }
  int dn = snprintf(dir_out, dir_cap, "%s/7a07dcbada7a", root);
  return dn > 0 && dn < 94 && (size_t)dn < dir_cap;
}

static bool resolve_host_js(char *out, size_t cap, const char *cli_js) {
  const char *explicit_host = non_empty_env("CAIRN_HOST_ENTRY");
  if (explicit_host) {
    size_t n = strlen(explicit_host);
    if (n >= cap) return false;
    memcpy(out, explicit_host, n + 1);
  } else {
    size_t len = strlen(cli_js);
    if (len < 8 || len >= cap || strcmp(cli_js + len - 8, "index.js") != 0 ||
        (len > 8 && cli_js[len - 9] != '/')) {
      return false;
    }
    memcpy(out, cli_js, len - 8);
    memcpy(out + len - 8, "host.js", 8);
  }
  return access(out, R_OK) == 0;
}

static long long monotonic_ms(void) {
  struct timespec ts;
  return clock_gettime(CLOCK_MONOTONIC, &ts) == 0
             ? (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000L
             : 0;
}

static int try_connect_unix(const struct sockaddr_un *addr, int *err_out) {
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  if (s < 0) {
    *err_out = errno;
    return -1;
  }
  if (connect(s, (const struct sockaddr *)addr, sizeof(*addr)) == 0) {
    *err_out = 0;
    return s;
  }
  *err_out = errno;
  close(s);
  return -1;
}

static const char *read_rpc_reply(int fd, line_reader *r, char *line,
                                  size_t cap, char id_digit) {
  for (int tries = 0; tries < 32; tries++) {
    if (!read_line(fd, r, line, cap)) return NULL;
    const char *id = find_json_key(line, "id");
    if (!id) continue;
    if (!match_json_id(id, id_digit)) return NULL;
    if (find_json_key(line, "error")) return NULL;
    return find_json_key(line, "result");
  }
  return NULL;
}

static bool is_valid_theme(const char *s) {
  static const char modes[] =
      "system\0dark\0light\0aurora\0amber\0crimson\0paper\0";
  for (const char *p = modes; *p; p += strlen(p) + 1) {
    if (strcmp(s, p) == 0) return true;
  }
  return false;
}

int main(int argc, char **argv) {
  int fd = -1;
  bool is_open = (argc >= 2 && strcmp(argv[1], "open") == 0);
  bool is_theme =
      (argc == 3 && strcmp(argv[1], "theme") == 0 && is_valid_theme(argv[2]));
  if ((!is_open && !is_theme) || has_fallback_env()) goto fb;

  bool new_window = false;
  bool focus_existing = false;
  bool force_native = false;
  const char *mode_str = NULL;
  const char *url = NULL;
  size_t url_len = 0;
  if (is_open) {
    for (int i = 2; i < argc; i++) {
      const char *arg = argv[i];
      if (strcmp(arg, "--browser") == 0) {
        if (mode_str && mode_str[0] == 'a') goto fb;
        mode_str = "browser";
      } else if (strcmp(arg, "--app") == 0) {
        if (mode_str && mode_str[0] == 'b') goto fb;
        mode_str = "app";
      } else if (strcmp(arg, "--new-window") == 0) {
        if (focus_existing) goto fb;
        new_window = true;
      } else if (strcmp(arg, "--focus") == 0) {
        if (new_window) goto fb;
        focus_existing = true;
      } else if (strcmp(arg, "--engine=native") == 0) {
        force_native = true;
      } else if (strcmp(arg, "--engine") == 0 && i + 1 < argc &&
                 strcmp(argv[i + 1], "native") == 0) {
        force_native = true;
        i++;
      } else if (arg[0] == '-') {
        goto fb;
      } else {
        if (url != NULL) goto fb;
        url = arg;
      }
    }
    if (url) {
      for (const char *p = url; *p; p++) {
        if ((unsigned char)*p < 0x20 || ++url_len > 2048) goto fb;
      }
      while (url_len > 0 && (url[0] == ' ' || url[0] == '\t')) {
        url++;
        url_len--;
      }
      while (url_len > 0 &&
             (url[url_len - 1] == ' ' || url[url_len - 1] == '\t')) {
        url_len--;
      }
      if (url_len == 0) url = NULL;
    }
    if (url == NULL && !focus_existing) new_window = true;
  }

  char host_dir[96];
  if (!compute_host_dir(host_dir, sizeof(host_dir))) goto fb;

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/host.sock", host_dir);

  bool cold_started = false;
  int conn_err = ENOENT;
  if (validate_host_dir(host_dir)) {
    fd = try_connect_unix(&addr, &conn_err);
  }

  if (fd < 0) {
    if (!is_open || (conn_err != ENOENT && conn_err != ECONNREFUSED)) goto fb;

    const char *node_bin = non_empty_env("CAIRN_NODE_BIN");
    if (!node_bin) node_bin = "/opt/cairn/node/bin/node";
    const char *cli_js = non_empty_env("CAIRN_CLI_JS");
    if (!cli_js) cli_js = "/opt/cairn/lib/out/index.js";

    char host_js[4096];
    if (!resolve_host_js(host_js, sizeof(host_js), cli_js) ||
        access(node_bin, X_OK) != 0 ||
        (!validate_host_dir(host_dir) &&
         (!mkdir_p_0700(host_dir) || !validate_host_dir(host_dir)))) {
      goto fb;
    }

    if (conn_err == ECONNREFUSED) {
      struct stat sst;
      if (lstat(addr.sun_path, &sst) == 0) {
        if (!S_ISSOCK(sst.st_mode) || sst.st_uid != getuid() ||
            (unlink(addr.sun_path) != 0 && errno != ENOENT)) {
          goto fb;
        }
      }
    }

    char boot_url_buf[2056];
    const char *boot_url = NULL;
    if (!url) {
      boot_url = "__home__";
    } else if (is_boot_url_candidate(url, url_len) &&
               url_len < sizeof(boot_url_buf)) {
      memcpy(boot_url_buf, url, url_len);
      boot_url_buf[url_len] = '\0';
      boot_url = boot_url_buf;
    }

    pid_t pid = fork();
    if (pid < 0) goto fb;
    if (pid == 0) {
      setsid();
      int devnull = open("/dev/null", O_RDWR);
      if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        dup2(devnull, STDOUT_FILENO);
        dup2(devnull, STDERR_FILENO);
        if (devnull > STDERR_FILENO) close(devnull);
      }
      char log_path[160];
      snprintf(log_path, sizeof(log_path), "%s/startup.log", host_dir);
      int log_fd = open(log_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
      if (log_fd >= 0) {
        dup2(log_fd, STDERR_FILENO);
        if (log_fd > STDERR_FILENO) close(log_fd);
      }
      unsetenv("DESKTOP_STARTUP_ID");
      if (boot_url) setenv("CAIRN_BOOT_URL", boot_url, 1);
      else unsetenv("CAIRN_BOOT_URL");
      if (force_native) setenv("CAIRN_SHELL", "native", 1);
      char *child_argv[4] = {(char *)node_bin, host_js, host_dir, NULL};
      execv(node_bin, child_argv);
      _exit(127);
    }

    static const unsigned char backoff_ms[] = {2, 3, 5, 8, 10, 12};
    const long long start_ms = monotonic_ms();
    for (size_t attempt = 0;; attempt++) {
      fd = try_connect_unix(&addr, &conn_err);
      if (fd >= 0) {
        cold_started = true;
        break;
      }
      if (conn_err != ENOENT && conn_err != ECONNREFUSED && conn_err != EINTR) {
        goto fb;
      }
      int child_st = 0;
      pid_t w = waitpid(pid, &child_st, WNOHANG);
      if (w == pid || (w < 0 && errno != EINTR)) goto fb;
      long long elapsed = monotonic_ms() - start_ms;
      if (elapsed >= 6000) goto fb;
      long long remaining = 6000 - elapsed;
      int wait_ms = backoff_ms[attempt < 6 ? attempt : 5];
      if ((long long)wait_ms > remaining) wait_ms = (int)remaining;
      struct timespec req = {.tv_sec = 0, .tv_nsec = (long)wait_ms * 1000000L};
      while (nanosleep(&req, &req) != 0 && errno == EINTR) {
      }
    }
  }

  struct timeval tv = {.tv_sec = (is_theme || cold_started) ? 15 : 1,
                       .tv_usec = (is_theme || cold_started) ? 0 : 500000};
  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0 ||
      setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) {
    goto fb;
  }

  static const char hello_req[] =
      "{\"id\":1,\"method\":\"hello\",\"spaceId\":null,\"args\":[]}\n";
  if (!write_all(fd, hello_req, sizeof(hello_req) - 1)) goto fb;

  line_reader reader = {.pos = 0, .len = 0};
  char line[16384];
  const char *hres = read_rpc_reply(fd, &reader, line, sizeof(line), '1');
  const char *hl = hres ? find_json_key(hres, "headless") : NULL;
  char ver_buf[64];
  if (!hres || !json_str_key(hres, "hostVersion", ver_buf, sizeof(ver_buf)) ||
      strcmp(ver_buf, CAIRN_HOST_VERSION) != 0 || !hl ||
      strncmp(hl, "false", 5) != 0) {
    goto fb;
  }

  char req_buf[8192];
  json_buf jb = {.buf = req_buf, .cap = sizeof(req_buf), .len = 0, .err = false};
  jb_str(&jb, "{\"id\":2,\"method\":\"");
  jb_str(&jb, is_theme ? "setTheme" : "openWindow");
  jb_str(&jb, "\",\"spaceId\":null,\"args\":[");

  if (is_theme) {
    jb_str(&jb, "\"");
    jb_str(&jb, argv[2]);
    jb_str(&jb, "\"]}\n");
  } else {
    if (!mode_str) {
      const char *env_mode = env2("CAIRN_OPEN_MODE", "EGO_OPEN_MODE");
      if (env_mode && ascii_ieq(env_mode, "app")) mode_str = "app";
      else if (env_mode && ascii_ieq(env_mode, "browser")) mode_str = "browser";
      else mode_str = "auto";
    }

    const char *h = getenv("CAIRN_HOME");
    if (!h) h = getenv("EGO_HOME");
    bool home_disabled = h && strcmp(h, "0") == 0;
    const char *cicon = getenv("CAIRN_WINDOW_ICON");
    bool icon_disabled = cicon && strcmp(cicon, "0") == 0;
    const char *display = non_empty_env("DISPLAY");
    const char *startup_id = non_empty_env("DESKTOP_STARTUP_ID");

    jb_str(&jb, "{");
    if (url) {
      jb_str(&jb, "\"url\":");
      jb_json_str(&jb, url, url_len);
      jb_str(&jb, ",");
    }
    jb_kv_bool(&jb, "\"newWindow\":", new_window);
    jb_kv_str(&jb, ",\"mode\":", mode_str);
    jb_kv_bool(&jb, ",\"homeDisabled\":", home_disabled);
    jb_kv_bool(&jb, ",\"iconDisabled\":", icon_disabled);
    if (display) jb_kv_str(&jb, ",\"display\":", display);
    if (startup_id) jb_kv_str(&jb, ",\"startupId\":", startup_id);
    jb_str(&jb, "}]}\n");
  }

  if (jb.err || !write_all(fd, jb.buf, jb.len)) goto fb;

  const char *res = read_rpc_reply(fd, &reader, line, sizeof(line), '2');
  if (!res) goto fb;

  if (is_theme) {
    char m_buf[32], r_buf[32];
    const char *rst = find_json_key(res, "restarted");
    bool restarted = rst && strncmp(rst, "true", 4) == 0;
    if (!json_str_key(res, "mode", m_buf, sizeof(m_buf)) ||
        !json_str_key(res, "resolved", r_buf, sizeof(r_buf)) ||
        (!restarted && (!rst || strncmp(rst, "false", 5) != 0))) {
      goto fb;
    }
    printf("theme: %s (resolved %s%s)\n", m_buf, r_buf,
           restarted ? ", restarted" : "");
  } else {
    char out_url[4096];
    if (!json_str_key(res, "url", out_url, sizeof(out_url))) goto fb;
    printf("Opened %s\n", out_url);
  }
  close(fd);
  fflush(stdout);
  return 0;

fb:
  if (fd >= 0) close(fd);
  fallback_exec(argc, argv);
}
