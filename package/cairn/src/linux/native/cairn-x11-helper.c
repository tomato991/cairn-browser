#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef unsigned long XID;
typedef XID Window;
typedef XID Atom;
typedef unsigned long Time;
typedef struct _XDisplay Display;
typedef int Bool;

enum {
  X_CreateNotify = 16,
  X_DestroyNotify = 17,
  X_UnmapNotify = 18,
  X_MapNotify = 19,
  X_ReparentNotify = 21,
  X_PropertyNotify = 28,
  X_ClientMessage = 33,
};

#define X_SubstructureNotifyMask 0x00080000L
#define X_SubstructureRedirectMask 0x00100000L
#define X_PropertyChangeMask 0x00400000L
#define X_XA_CARDINAL ((Atom)6)
#define X_PropModeReplace 0
#define X_CurrentTime ((Time)0)
#define X_IsViewable 2

typedef struct {
  char *res_name;
  char *res_class;
} XClassHint;

typedef struct {
  int x, y;
  int width, height;
  int border_width;
  int depth;
  void *visual;
  Window root;
  int class;
  int bit_gravity;
  int win_gravity;
  int backing_store;
  unsigned long backing_planes;
  unsigned long backing_pixel;
  Bool save_under;
  XID colormap;
  Bool map_installed;
  int map_state;
  long all_event_masks;
  long your_event_mask;
  long do_not_propagate_mask;
  Bool override_redirect;
  void *screen;
} XWindowAttributes;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window window;
} XAnyEvent;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window parent;
  Window window;
  int x, y;
  int width, height;
  int border_width;
  Bool override_redirect;
} XCreateWindowEvent;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window event;
  Window window;
} XDestroyWindowEvent;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window event;
  Window window;
  Bool override_redirect;
} XMapEvent;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window event;
  Window window;
  Window parent;
  int x, y;
  Bool override_redirect;
} XReparentEvent;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window window;
  Atom atom;
  Time time;
  int state;
} XPropertyEvent;

typedef struct {
  int type;
  unsigned long serial;
  Bool send_event;
  Display *display;
  Window window;
  Atom message_type;
  int format;
  union {
    char b[20];
    short s[10];
    long l[5];
  } data;
} XClientMessageEvent;

typedef union {
  int type;
  XAnyEvent xany;
  XCreateWindowEvent xcreatewindow;
  XDestroyWindowEvent xdestroywindow;
  XMapEvent xmap;
  XReparentEvent xreparent;
  XPropertyEvent xproperty;
  XClientMessageEvent xclient;
  long pad[24];
} XEvent;

typedef int (*XErrorHandler)(Display *, void *);

static Display *(*fn_XOpenDisplay)(const char *);
static int (*fn_XCloseDisplay)(Display *);
static Window (*fn_XDefaultRootWindow)(Display *);
static XErrorHandler (*fn_XSetErrorHandler)(XErrorHandler);
static int (*fn_XConnectionNumber)(Display *);
static int (*fn_XSelectInput)(Display *, Window, long);
static Atom (*fn_XInternAtom)(Display *, const char *, Bool);
static int (*fn_XQueryTree)(Display *, Window, Window *, Window *, Window **, unsigned int *);
static int (*fn_XFree)(void *);
static int (*fn_XGetWindowAttributes)(Display *, Window, XWindowAttributes *);
static XClassHint *(*fn_XAllocClassHint)(void);
static int (*fn_XGetClassHint)(Display *, Window, XClassHint *);
static int (*fn_XGetWindowProperty)(Display *, Window, Atom, long, long, Bool, Atom,
                                    Atom *, int *, unsigned long *, unsigned long *,
                                    unsigned char **);
static int (*fn_XChangeProperty)(Display *, Window, Atom, Atom, int, int,
                                 const unsigned char *, int);
static int (*fn_XSendEvent)(Display *, Window, Bool, long, XEvent *);
static int (*fn_XRaiseWindow)(Display *, Window);
static int (*fn_XPending)(Display *);
static int (*fn_XNextEvent)(Display *, XEvent *);
static int (*fn_XFlush)(Display *);

static int ignore_x_error(Display *dpy, void *err) {
  (void)dpy;
  (void)err;
  return 0;
}

static bool load_x11(void **lib_out) {
  void *lib = dlopen("libX11.so.6", RTLD_LAZY);
  if (!lib) return false;
#define LOAD_SYM(name)                                                         \
  do {                                                                         \
    *(void **)(&fn_##name) = dlsym(lib, #name);                                \
    if (!fn_##name) {                                                          \
      dlclose(lib);                                                            \
      return false;                                                            \
    }                                                                          \
  } while (0)
  LOAD_SYM(XOpenDisplay);
  LOAD_SYM(XCloseDisplay);
  LOAD_SYM(XDefaultRootWindow);
  LOAD_SYM(XSetErrorHandler);
  LOAD_SYM(XConnectionNumber);
  LOAD_SYM(XSelectInput);
  LOAD_SYM(XInternAtom);
  LOAD_SYM(XQueryTree);
  LOAD_SYM(XFree);
  LOAD_SYM(XGetWindowAttributes);
  LOAD_SYM(XAllocClassHint);
  LOAD_SYM(XGetClassHint);
  LOAD_SYM(XGetWindowProperty);
  LOAD_SYM(XChangeProperty);
  LOAD_SYM(XSendEvent);
  LOAD_SYM(XRaiseWindow);
  LOAD_SYM(XPending);
  LOAD_SYM(XNextEvent);
  LOAD_SYM(XFlush);
#undef LOAD_SYM
  *lib_out = lib;
  return true;
}

static Display *g_dpy = NULL;
static Window g_root = 0;
static Atom g_atom_wm_class = 0;
static Atom g_atom_net_wm_icon = 0;
static Atom g_atom_net_active_window = 0;
static Atom g_atom_net_startup_info_begin = 0;
static Atom g_atom_net_startup_info = 0;

static unsigned long *g_icon_data = NULL;
static size_t g_icon_len = 0;

#define MAX_TRACKED 64
static Window g_tracked[MAX_TRACKED];
static size_t g_tracked_count = 0;
static Window g_last_cairn_win = 0;
static char g_pending_startup_id[512] = "";

static bool load_argb_icon(const char *path) {
  FILE *fp = fopen(path, "rb");
  if (!fp) return false;
  uint32_t hdr[2];
  if (fread(hdr, sizeof(uint32_t), 2, fp) != 2) {
    fclose(fp);
    return false;
  }
  uint64_t w = hdr[0];
  uint64_t h = hdr[1];
  if (w == 0 || h == 0 || w * h > 65533ULL) {
    fclose(fp);
    return false;
  }
  size_t count = (size_t)(w * h);
  uint32_t *pixels = malloc(count * sizeof(uint32_t));
  unsigned long *words = malloc((count + 2) * sizeof(unsigned long));
  if (!pixels || !words) {
    free(pixels);
    free(words);
    fclose(fp);
    return false;
  }
  if (fread(pixels, sizeof(uint32_t), count, fp) != count) {
    free(pixels);
    free(words);
    fclose(fp);
    return false;
  }
  fclose(fp);
  words[0] = (unsigned long)w;
  words[1] = (unsigned long)h;
  for (size_t i = 0; i < count; i++) words[2 + i] = (unsigned long)pixels[i];
  free(pixels);
  g_icon_data = words;
  g_icon_len = count + 2;
  return true;
}

static bool is_tracked(Window w) {
  for (size_t i = 0; i < g_tracked_count; i++) {
    if (g_tracked[i] == w) return true;
  }
  return false;
}

static void untrack_window(Window w) {
  for (size_t i = 0; i < g_tracked_count; i++) {
    if (g_tracked[i] == w) {
      memmove(&g_tracked[i], &g_tracked[i + 1],
              (g_tracked_count - i - 1) * sizeof(Window));
      g_tracked_count--;
      break;
    }
  }
  if (g_last_cairn_win == w) {
    g_last_cairn_win = g_tracked_count ? g_tracked[g_tracked_count - 1] : 0;
  }
}

static void ensure_icon(Window w) {
  if (!g_icon_data || g_icon_len < 3) return;
  Atom actual_type = 0;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  int rc = fn_XGetWindowProperty(g_dpy, w, g_atom_net_wm_icon, 0, 3, 0,
                                 X_XA_CARDINAL, &actual_type, &actual_format,
                                 &nitems, &bytes_after, &prop);
  bool matches = false;
  if (rc == 0 && prop && actual_type == X_XA_CARDINAL &&
      actual_format == 32 && nitems >= 3) {
    const unsigned long *vals = (const unsigned long *)prop;
    if (vals[0] == g_icon_data[0] && vals[1] == g_icon_data[1] &&
        vals[2] == g_icon_data[2]) {
      matches = true;
    }
  }
  if (prop) fn_XFree(prop);
  if (!matches) {
    fn_XChangeProperty(g_dpy, w, g_atom_net_wm_icon, X_XA_CARDINAL, 32,
                       X_PropModeReplace, (const unsigned char *)g_icon_data,
                       (int)g_icon_len);
    fn_XFlush(g_dpy);
  }
}

static void remove_startup_id(const char *sid) {
  if (!sid || !sid[0] || strcmp(sid, "-") == 0) return;
  char msg[1024];
  size_t pos = 0;
  static const char prefix[] = "remove: ID=\"";
  memcpy(msg, prefix, sizeof(prefix) - 1);
  pos = sizeof(prefix) - 1;
  for (const char *p = sid; *p && pos + 4 < sizeof(msg); p++) {
    if (*p == '"' || *p == '\\') msg[pos++] = '\\';
    msg[pos++] = *p;
  }
  if (pos + 2 >= sizeof(msg)) return;
  msg[pos++] = '"';
  msg[pos++] = '\0';

  for (size_t off = 0; off < pos; off += 20) {
    XEvent ev;
    memset(&ev, 0, sizeof(ev));
    ev.xclient.type = X_ClientMessage;
    ev.xclient.display = g_dpy;
    ev.xclient.window = g_root;
    ev.xclient.message_type =
        (off == 0) ? g_atom_net_startup_info_begin : g_atom_net_startup_info;
    ev.xclient.format = 8;
    size_t chunk = pos - off;
    if (chunk > 20) chunk = 20;
    memcpy(ev.xclient.data.b, msg + off, chunk);
    fn_XSendEvent(g_dpy, g_root, 0, X_PropertyChangeMask, &ev);
  }
  fn_XFlush(g_dpy);
}

static bool is_candidate_window(Window w, XWindowAttributes *attr_out) {
  XWindowAttributes attr;
  memset(&attr, 0, sizeof(attr));
  if (!fn_XGetWindowAttributes(g_dpy, w, &attr)) return false;
  if (attr.override_redirect || attr.width <= 10 || attr.height <= 10) {
    return false;
  }
  if (attr_out) *attr_out = attr;
  return true;
}

static bool is_cairn_window(Window w, bool *viewable_out) {
  XWindowAttributes attr;
  if (!is_candidate_window(w, &attr)) return false;
  XClassHint *hint = fn_XAllocClassHint();
  if (!hint) return false;
  bool match = false;
  if (fn_XGetClassHint(g_dpy, w, hint)) {
    if (hint->res_class && strcmp(hint->res_class, "Cairn") == 0) {
      match = true;
    }
    if (hint->res_name) fn_XFree(hint->res_name);
    if (hint->res_class) fn_XFree(hint->res_class);
  }
  fn_XFree(hint);
  if (match && viewable_out) *viewable_out = (attr.map_state == X_IsViewable);
  return match;
}

static void track_window(Window w, bool viewable) {
  if (!is_tracked(w)) {
    if (g_tracked_count == MAX_TRACKED) {
      memmove(&g_tracked[0], &g_tracked[1], (MAX_TRACKED - 1) * sizeof(Window));
      g_tracked_count--;
    }
    g_tracked[g_tracked_count++] = w;
    fn_XSelectInput(g_dpy, w, X_PropertyChangeMask);
  }
  if (viewable || !g_last_cairn_win || !is_cairn_window(g_last_cairn_win, NULL)) {
    g_last_cairn_win = w;
  }
  ensure_icon(w);
  if (viewable && g_pending_startup_id[0] != '\0') {
    remove_startup_id(g_pending_startup_id);
    g_pending_startup_id[0] = '\0';
  }
}

static bool inspect_window_or_children(Window w, int depth) {
  bool viewable = false;
  if (is_cairn_window(w, &viewable)) {
    track_window(w, viewable);
    return true;
  }
  if (depth <= 1) return false;
  Window r_ret = 0, p_ret = 0;
  Window *children = NULL;
  unsigned int nchildren = 0;
  if (!fn_XQueryTree(g_dpy, w, &r_ret, &p_ret, &children, &nchildren)) {
    return false;
  }
  bool found = false;
  for (unsigned int i = 0; i < nchildren; i++) {
    if (inspect_window_or_children(children[i], depth - 1)) found = true;
  }
  if (children) fn_XFree(children);
  return found;
}

static void scan_windows(void) {
  Window r_ret = 0, p_ret = 0;
  Window *children = NULL;
  unsigned int nchildren = 0;
  if (!fn_XQueryTree(g_dpy, g_root, &r_ret, &p_ret, &children, &nchildren)) {
    return;
  }
  for (unsigned int i = 0; i < nchildren; i++) {
    if (!is_tracked(children[i]) && is_candidate_window(children[i], NULL)) {
      fn_XSelectInput(g_dpy, children[i], X_PropertyChangeMask);
    }
    inspect_window_or_children(children[i], 4);
  }
  if (children) fn_XFree(children);
}

static Time parse_startup_timestamp(const char *sid) {
  if (!sid) return X_CurrentTime;
  const char *t = strstr(sid, "_TIME");
  if (!t) return X_CurrentTime;
  t += 5;
  if (*t < '0' || *t > '9') return X_CurrentTime;
  char *end = NULL;
  unsigned long val = strtoul(t, &end, 10);
  if (end == t) return X_CurrentTime;
  return (Time)val;
}

static void handle_command(char *line) {
  size_t len = strlen(line);
  while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) {
    line[--len] = '\0';
  }
  if (strncmp(line, "ACTIVATE ", 9) == 0) {
    const char *sid = line + 9;
    bool viewable = false;
    while (g_last_cairn_win && !is_cairn_window(g_last_cairn_win, &viewable)) {
      untrack_window(g_last_cairn_win);
    }
    if (!g_last_cairn_win) {
      scan_windows();
    }
    if (g_last_cairn_win) {
      XEvent ev;
      memset(&ev, 0, sizeof(ev));
      ev.xclient.type = X_ClientMessage;
      ev.xclient.display = g_dpy;
      ev.xclient.window = g_last_cairn_win;
      ev.xclient.message_type = g_atom_net_active_window;
      ev.xclient.format = 32;
      ev.xclient.data.l[0] = 2;
      ev.xclient.data.l[1] = (long)parse_startup_timestamp(sid);
      fn_XSendEvent(g_dpy, g_root, 0,
                    X_SubstructureRedirectMask | X_SubstructureNotifyMask, &ev);
      fn_XRaiseWindow(g_dpy, g_last_cairn_win);
      ensure_icon(g_last_cairn_win);
    }
    remove_startup_id(sid);
    fn_XFlush(g_dpy);
  } else if (strncmp(line, "APPLY ", 6) == 0) {
    const char *sid = line + 6;
    if (sid[0] && strcmp(sid, "-") != 0) {
      snprintf(g_pending_startup_id, sizeof(g_pending_startup_id), "%s", sid);
    } else {
      g_pending_startup_id[0] = '\0';
    }
    scan_windows();
    fn_XFlush(g_dpy);
  }
}

static void handle_xevent(XEvent *ev) {
  switch (ev->type) {
    case X_CreateNotify:
      if (!ev->xcreatewindow.override_redirect &&
          ev->xcreatewindow.width > 10 && ev->xcreatewindow.height > 10) {
        fn_XSelectInput(g_dpy, ev->xcreatewindow.window, X_PropertyChangeMask);
        inspect_window_or_children(ev->xcreatewindow.window, 1);
      }
      break;
    case X_ReparentNotify:
      if (!ev->xreparent.override_redirect) {
        inspect_window_or_children(ev->xreparent.window, 1);
      }
      break;
    case X_MapNotify:
      if (!ev->xmap.override_redirect) {
        inspect_window_or_children(ev->xmap.window, 4);
      }
      break;
    case X_DestroyNotify:
      untrack_window(ev->xdestroywindow.window);
      break;
    case X_PropertyNotify: {
      Window w = ev->xproperty.window;
      if (is_tracked(w)) {
        if (ev->xproperty.atom == g_atom_net_wm_icon) {
          ensure_icon(w);
        } else if (ev->xproperty.atom == g_atom_wm_class) {
          bool viewable = false;
          if (is_cairn_window(w, &viewable)) {
            track_window(w, viewable);
          } else {
            untrack_window(w);
          }
        }
      } else if (ev->xproperty.atom == g_atom_wm_class ||
                 ev->xproperty.atom == g_atom_net_wm_icon) {
        bool viewable = false;
        if (is_cairn_window(w, &viewable)) {
          track_window(w, viewable);
        }
      }
      break;
    }
    default:
      break;
  }
}

int main(int argc, char **argv) {
  const char *argb_path = NULL;
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], "--argb") == 0) {
      argb_path = argv[i + 1];
      break;
    }
  }
  if (!argb_path || !load_argb_icon(argb_path)) return 0;

  void *x11_lib = NULL;
  if (!load_x11(&x11_lib)) {
    free(g_icon_data);
    return 0;
  }

  fn_XSetErrorHandler(ignore_x_error);
  g_dpy = fn_XOpenDisplay(NULL);
  if (!g_dpy) {
    free(g_icon_data);
    dlclose(x11_lib);
    return 0;
  }

  g_root = fn_XDefaultRootWindow(g_dpy);
  g_atom_wm_class = fn_XInternAtom(g_dpy, "WM_CLASS", 0);
  g_atom_net_wm_icon = fn_XInternAtom(g_dpy, "_NET_WM_ICON", 0);
  g_atom_net_active_window = fn_XInternAtom(g_dpy, "_NET_ACTIVE_WINDOW", 0);
  g_atom_net_startup_info_begin =
      fn_XInternAtom(g_dpy, "_NET_STARTUP_INFO_BEGIN", 0);
  g_atom_net_startup_info = fn_XInternAtom(g_dpy, "_NET_STARTUP_INFO", 0);

  fn_XSelectInput(g_dpy, g_root, X_SubstructureNotifyMask);
  scan_windows();
  fn_XFlush(g_dpy);

  int stdin_flags = fcntl(STDIN_FILENO, F_GETFL, 0);
  if (stdin_flags >= 0) fcntl(STDIN_FILENO, F_SETFL, stdin_flags | O_NONBLOCK);

  int x_fd = fn_XConnectionNumber(g_dpy);
  char in_buf[2048];
  size_t in_len = 0;

  for (;;) {
    while (fn_XPending(g_dpy) > 0) {
      XEvent ev;
      fn_XNextEvent(g_dpy, &ev);
      handle_xevent(&ev);
    }
    fn_XFlush(g_dpy);

    struct pollfd pfds[2] = {
        {.fd = STDIN_FILENO, .events = POLLIN, .revents = 0},
        {.fd = x_fd, .events = POLLIN, .revents = 0},
    };
    int prc = poll(pfds, 2, -1);
    if (prc < 0) {
      if (errno == EINTR) continue;
      break;
    }

    if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      bool eof = false;
      for (;;) {
        if (in_len >= sizeof(in_buf) - 1) in_len = 0;
        ssize_t n = read(STDIN_FILENO, in_buf + in_len, sizeof(in_buf) - 1 - in_len);
        if (n > 0) {
          in_len += (size_t)n;
          in_buf[in_len] = '\0';
          char *start = in_buf;
          char *nl;
          while ((nl = strchr(start, '\n')) != NULL) {
            *nl = '\0';
            handle_command(start);
            start = nl + 1;
          }
          size_t rem = (size_t)(in_buf + in_len - start);
          if (rem > 0 && start != in_buf) memmove(in_buf, start, rem);
          in_len = rem;
        } else if (n == 0) {
          eof = true;
          break;
        } else {
          if (errno == EINTR) continue;
          if (errno == EAGAIN || errno == EWOULDBLOCK) break;
          eof = true;
          break;
        }
      }
      if (eof || (pfds[0].revents & (POLLHUP | POLLERR))) break;
    }

    if (pfds[1].revents & (POLLERR | POLLHUP)) break;
  }

  fn_XCloseDisplay(g_dpy);
  free(g_icon_data);
  dlclose(x11_lib);
  return 0;
}
