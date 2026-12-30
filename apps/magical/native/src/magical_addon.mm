#import <napi.h>
#import <AppKit/AppKit.h>
#import <dlfcn.h>
#include <mutex>
#include <memory>

// C function pointers loaded from the Swift dylib
typedef void (*SetCallbackFn)(void (*)(const char*, const char*));
typedef void (*AttachFn)(void*);
typedef void (*DetachFn)(void);
typedef void (*UpdateAccountsFn)(const char*);
typedef void (*UpdateInvitesFn)(const char*);
typedef void (*UpdateLabelsFn)(const char*);
typedef void (*RunCustomizationFn)(void);
typedef void (*SetItemEnabledFn)(const char*, bool);
typedef void (*SetDateLockFn)(bool);
typedef void (*SetShareUrlFn)(const char*);
typedef void (*UpdateDockDateFn)(int, const char*, const char*);
typedef void (*UpdateDockSvgFn)(const char*);
typedef void (*SetDockBadgeFn)(const char*);
typedef void (*ReloadWidgetsFn)(void);
typedef char* (*GroupContainerPathFn)(const char*);
typedef char* (*AppGroupIdentifierFn)(void);
typedef char* (*LocalCacheKeyFn)(void);
typedef void (*SidebarAttachFn)(void*);
typedef double (*SidebarSetVisibleFn)(bool, bool);
typedef void (*SidebarUpdateDataFn)(const char*);
// firstWeekday is 0 when the caller has no value yet, which `SidebarModel` reads as "use
// the Mac's region"; Apple's .weekday numbering uses 1-7, so 0 is free to mean absent.
typedef void (*SidebarSetViewModeFn)(const char*, const char*, int);
typedef void (*SidebarSetTransparencyFn)(bool, bool);
typedef void (*SidebarSetScrollPositionFn)(double, double, double, double, double);
typedef void (*TraySetCallbackFn)(void (*)(const char*, const char*));
typedef void (*TrayCreateFn)(void);
typedef void (*TrayUpdateFn)(const char*);
typedef void (*TrayDestroyFn)(void);
typedef void (*FocusSetCallbackFn)(void (*)(void));
typedef void (*FocusWatchFn)(const char*);
typedef void (*LogSinkFn)(const char*, const char*, const char*);
typedef void (*SetLogSinkFn)(LogSinkFn);
typedef void (*ClearLogSinkFn)(void);
typedef void (*SettingsSetCallbackFn)(void (*)(const char*, const char*));
typedef void (*SettingsShowFn)(const char*);
typedef void (*SettingsUpdateFn)(const char*);

static SetCallbackFn fn_set_callback = nullptr;
static AttachFn fn_attach = nullptr;
static DetachFn fn_detach = nullptr;
static UpdateAccountsFn fn_update_accounts = nullptr;
static UpdateInvitesFn fn_update_invites = nullptr;
static UpdateLabelsFn fn_update_labels = nullptr;
static RunCustomizationFn fn_run_customization = nullptr;
static SetItemEnabledFn fn_set_item_enabled = nullptr;
static SetDateLockFn fn_set_date_lock = nullptr;
static SetShareUrlFn fn_set_share_url = nullptr;
static UpdateDockDateFn fn_update_dock_date = nullptr;
static UpdateDockSvgFn fn_update_dock_svg = nullptr;
static SetDockBadgeFn fn_set_dock_badge = nullptr;
static ReloadWidgetsFn fn_reload_widgets = nullptr;
static GroupContainerPathFn fn_group_container_path = nullptr;
static AppGroupIdentifierFn fn_app_group_identifier = nullptr;
static LocalCacheKeyFn fn_local_cache_key = nullptr;
static SidebarAttachFn fn_sidebar_attach = nullptr;
static SidebarSetVisibleFn fn_sidebar_set_visible = nullptr;
static SidebarUpdateDataFn fn_sidebar_update_data = nullptr;
static SidebarSetViewModeFn fn_sidebar_set_view_mode = nullptr;
static SidebarSetTransparencyFn fn_sidebar_set_transparency = nullptr;
static SidebarSetScrollPositionFn fn_sidebar_set_scroll_position = nullptr;
static TraySetCallbackFn fn_tray_set_callback = nullptr;
static TrayCreateFn fn_tray_create = nullptr;
static TrayUpdateFn fn_tray_update = nullptr;
static TrayDestroyFn fn_tray_destroy = nullptr;
static FocusSetCallbackFn fn_focus_set_callback = nullptr;
static FocusWatchFn fn_focus_watch = nullptr;
static SetLogSinkFn fn_set_log_sink = nullptr;
static ClearLogSinkFn fn_clear_log_sink = nullptr;
static SettingsSetCallbackFn fn_settings_set_callback = nullptr;
static SettingsShowFn fn_settings_show = nullptr;
static SettingsUpdateFn fn_settings_update = nullptr;
static void* dylibHandle = nullptr;

// JavaScript callback reference (called from Swift via C bridge)
static Napi::ThreadSafeFunction tsfn;

// The status item's own events, kept off `tsfn` so a toolbar action handler and a tray
// handler are separate registrations rather than one function that inspects the name.
static Napi::ThreadSafeFunction trayTsfn;

// The App Intents extension's notification, kept off both of the above because it carries
// no method and no params: it says the filter file may have changed, nothing more.
static Napi::ThreadSafeFunction focusTsfn;

// The Settings window's own events: the edits it posts and the account actions its tabs
// raise. Separate from the tray's, which are a different surface with different methods.
static Napi::ThreadSafeFunction settingsTsfn;

// The dylib's `AppLog` lines. In this process its stderr is Electron's, so without this
// route a tray or Settings fault leaves nothing in `main.log` to attach to a report.
static Napi::ThreadSafeFunction logTsfn;

// Held while the handle is read or released. `CloseLogSink` finishes the handle on quit, and
// a line arriving at that moment would otherwise call into one that no longer exists.
static std::mutex logMutex;
static bool logClosed = false;

// `NonBlockingCall` rather than the `BlockingCall` the surfaces use: a log line must never
// hold the thread up, and AppKit draws on the same one, so this hands the line to the event
// loop and returns. The queue is unbounded, so a stalled loop delays a line rather than
// dropping it.
static void appLogBridge(const char* level, const char* category, const char* message) {
  std::lock_guard<std::mutex> held(logMutex);
  if (logClosed || !logTsfn) return;
  std::string l(level);
  std::string c(category);
  std::string m(message);
  logTsfn.NonBlockingCall([l, c, m](Napi::Env env, Napi::Function jsCallback) {
    jsCallback.Call({
      Napi::String::New(env, l),
      Napi::String::New(env, c),
      Napi::String::New(env, m),
    });
  });
}

static void focusChangedBridge() {
  if (focusTsfn) {
    focusTsfn.BlockingCall([](Napi::Env env, Napi::Function jsCallback) {
      jsCallback.Call({});
    });
  }
}

static void settingsEventBridge(const char* method, const char* paramsJson) {
  if (settingsTsfn) {
    std::string m(method);
    std::string p(paramsJson);
    settingsTsfn.BlockingCall([m, p](Napi::Env env, Napi::Function jsCallback) {
      jsCallback.Call({
        Napi::String::New(env, m),
        Napi::String::New(env, p),
      });
    });
  }
}

static void trayEventBridge(const char* method, const char* paramsJson) {
  if (trayTsfn) {
    std::string m(method);
    std::string p(paramsJson);
    trayTsfn.BlockingCall([m, p](Napi::Env env, Napi::Function jsCallback) {
      jsCallback.Call({
        Napi::String::New(env, m),
        Napi::String::New(env, p),
      });
    });
  }
}

static void actionBridge(const char* action, const char* value) {
  if (tsfn) {
    std::string a(action);
    std::string v(value);
    tsfn.BlockingCall([a, v](Napi::Env env, Napi::Function jsCallback) {
      jsCallback.Call({
        Napi::String::New(env, a),
        Napi::String::New(env, v),
      });
    });
  }
}

static bool loadDylib(Napi::Env env, const std::string& path) {
  if (dylibHandle) return true;

  dylibHandle = dlopen(path.c_str(), RTLD_NOW);
  if (!dylibHandle) {
    Napi::Error::New(env, std::string("Failed to load Magical toolbar dylib: ") + dlerror())
      .ThrowAsJavaScriptException();
    return false;
  }

  fn_set_callback = (SetCallbackFn)dlsym(dylibHandle, "toolbar_set_callback");
  fn_attach = (AttachFn)dlsym(dylibHandle, "toolbar_attach");
  fn_detach = (DetachFn)dlsym(dylibHandle, "toolbar_detach");
  fn_update_accounts = (UpdateAccountsFn)dlsym(dylibHandle, "toolbar_update_accounts");
  fn_update_invites = (UpdateInvitesFn)dlsym(dylibHandle, "toolbar_update_invites");
  fn_update_labels = (UpdateLabelsFn)dlsym(dylibHandle, "toolbar_update_labels");
  fn_run_customization = (RunCustomizationFn)dlsym(dylibHandle, "toolbar_run_customization");
  fn_set_item_enabled = (SetItemEnabledFn)dlsym(dylibHandle, "toolbar_set_item_enabled");
  fn_set_date_lock = (SetDateLockFn)dlsym(dylibHandle, "toolbar_set_date_lock");
  fn_set_share_url = (SetShareUrlFn)dlsym(dylibHandle, "toolbar_set_share_url");
  fn_update_dock_date = (UpdateDockDateFn)dlsym(dylibHandle, "dock_tile_update_date");
  fn_update_dock_svg = (UpdateDockSvgFn)dlsym(dylibHandle, "dock_tile_update_svg");
  fn_set_dock_badge = (SetDockBadgeFn)dlsym(dylibHandle, "dock_tile_set_badge");
  fn_reload_widgets = (ReloadWidgetsFn)dlsym(dylibHandle, "widgets_reload_all");
  fn_group_container_path =
    (GroupContainerPathFn)dlsym(dylibHandle, "widgets_group_container_path");
  fn_app_group_identifier =
    (AppGroupIdentifierFn)dlsym(dylibHandle, "widgets_app_group_identifier");
  fn_local_cache_key = (LocalCacheKeyFn)dlsym(dylibHandle, "localcache_key");
  fn_sidebar_attach = (SidebarAttachFn)dlsym(dylibHandle, "sidebar_attach");
  fn_sidebar_set_visible = (SidebarSetVisibleFn)dlsym(dylibHandle, "sidebar_set_visible");
  fn_sidebar_update_data = (SidebarUpdateDataFn)dlsym(dylibHandle, "sidebar_update_data");
  fn_sidebar_set_view_mode = (SidebarSetViewModeFn)dlsym(dylibHandle, "sidebar_set_view_mode");
  fn_sidebar_set_transparency = (SidebarSetTransparencyFn)dlsym(dylibHandle, "sidebar_set_transparency");
  fn_sidebar_set_scroll_position = (SidebarSetScrollPositionFn)dlsym(dylibHandle, "sidebar_set_scroll_position");
  fn_tray_set_callback = (TraySetCallbackFn)dlsym(dylibHandle, "tray_set_callback");
  fn_tray_create = (TrayCreateFn)dlsym(dylibHandle, "tray_create");
  fn_tray_update = (TrayUpdateFn)dlsym(dylibHandle, "tray_update");
  fn_tray_destroy = (TrayDestroyFn)dlsym(dylibHandle, "tray_destroy");
  fn_focus_set_callback = (FocusSetCallbackFn)dlsym(dylibHandle, "focus_set_callback");
  fn_focus_watch = (FocusWatchFn)dlsym(dylibHandle, "focus_watch");
  fn_set_log_sink = (SetLogSinkFn)dlsym(dylibHandle, "app_log_set_sink");
  fn_clear_log_sink = (ClearLogSinkFn)dlsym(dylibHandle, "app_log_clear_sink");
  fn_settings_set_callback =
    (SettingsSetCallbackFn)dlsym(dylibHandle, "settings_set_callback");
  fn_settings_show = (SettingsShowFn)dlsym(dylibHandle, "settings_show");
  fn_settings_update = (SettingsUpdateFn)dlsym(dylibHandle, "settings_update");

  // The Focus symbols are required rather than optional: a dylib without them loads and
  // then silently never updates the filter, which looks like a Focus that does nothing.
  if (!fn_set_callback || !fn_attach || !fn_detach || !fn_update_accounts ||
      !fn_tray_set_callback || !fn_tray_create || !fn_tray_update || !fn_tray_destroy ||
      !fn_focus_set_callback || !fn_focus_watch || !fn_settings_set_callback ||
      !fn_settings_show || !fn_settings_update) {
    Napi::Error::New(env, "Missing symbols in Magical toolbar dylib").ThrowAsJavaScriptException();
    dlclose(dylibHandle);
    dylibHandle = nullptr;
    return false;
  }

  return true;
}

// JS: init(dylibPath: string, callback: (action, value) => void)
static Napi::Value Init(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsFunction()) {
    Napi::TypeError::New(env, "Expected (dylibPath: string, callback: function)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string dylibPath = info[0].As<Napi::String>().Utf8Value();
  if (!loadDylib(env, dylibPath)) return env.Undefined();

  tsfn = Napi::ThreadSafeFunction::New(
    env, info[1].As<Napi::Function>(), "MagicalToolbarAction", 0, 1);

  fn_set_callback(actionBridge);

  return env.Undefined();
}

// JS: attach(nativeWindowHandle: Buffer)
static Napi::Value Attach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (!fn_attach) {
    Napi::Error::New(env, "Toolbar not initialised").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  if (info.Length() < 1 || !info[0].IsBuffer()) {
    Napi::TypeError::New(env, "Expected (nativeWindowHandle: Buffer)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Buffer<void*> buf = info[0].As<Napi::Buffer<void*>>();
  void* nsViewPtr = *reinterpret_cast<void**>(buf.Data());

  fn_attach(nsViewPtr);
  return env.Undefined();
}

// JS: detach()
static Napi::Value Detach(const Napi::CallbackInfo& info) {
  if (fn_detach) fn_detach();
  return info.Env().Undefined();
}

// JS: updateAccounts(json: string)
static Napi::Value UpdateAccounts(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (json: string)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string json = info[0].As<Napi::String>().Utf8Value();
  if (fn_update_accounts) fn_update_accounts(json.c_str());

  return env.Undefined();
}

// JS: updateInvites(json: string)
static Napi::Value UpdateInvites(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (json: string)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string json = info[0].As<Napi::String>().Utf8Value();
  if (fn_update_invites) fn_update_invites(json.c_str());

  return env.Undefined();
}

// JS: updateLabels(json: string)
static Napi::Value UpdateLabels(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (json: string)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string json = info[0].As<Napi::String>().Utf8Value();
  if (fn_update_labels) fn_update_labels(json.c_str());

  return env.Undefined();
}

// JS: runCustomization()
static Napi::Value RunCustomization(const Napi::CallbackInfo& info) {
  if (fn_run_customization) fn_run_customization();
  return info.Env().Undefined();
}

// JS: setDateLock(enabled: boolean)
static Napi::Value SetDateLock(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsBoolean()) {
    Napi::TypeError::New(env, "Expected (enabled: boolean)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  if (fn_set_date_lock) fn_set_date_lock(info[0].As<Napi::Boolean>().Value());
  return env.Undefined();
}

// JS: setItemEnabled(itemId: string, enabled: boolean)
static Napi::Value SetItemEnabled(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsBoolean()) {
    Napi::TypeError::New(env, "Expected (itemId: string, enabled: boolean)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string itemId = info[0].As<Napi::String>().Utf8Value();
  bool enabled = info[1].As<Napi::Boolean>().Value();
  if (fn_set_item_enabled) fn_set_item_enabled(itemId.c_str(), enabled);

  return env.Undefined();
}

// JS: setShareUrl(url: string)
// The native share picker asks its delegate for items synchronously, so the link has to
// be pushed across before the user clicks it.
static Napi::Value SetShareUrl(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (url: string)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string url = info[0].As<Napi::String>().Utf8Value();
  if (fn_set_share_url) fn_set_share_url(url.c_str());

  return env.Undefined();
}

// Sharing picker delegate: retains the picker while its sheet is up, then stands in as
// the chosen service's delegate so the caller is told when the service has finished with
// the items. Magical shares a link and nothing else, so there is no temporary file to
// remove; the completion is here so both apps reach the picker through one shape.
//
// One delegate per picker rather than one shared instance, because two pickers in flight
// would otherwise share a single completion and the first to finish would answer for both.
@interface MagicalSharingDelegate : NSObject <NSSharingServicePickerDelegate, NSSharingServiceDelegate>
@property (nonatomic, strong) NSSharingServicePicker* activePicker;
@property (nonatomic, copy) void (^completion)(void);
- (void)finish;
@end

// Holds each delegate alive from the moment its picker opens until its service reports.
static NSMutableSet<MagicalSharingDelegate*>* gSharingDelegates = nil;

@implementation MagicalSharingDelegate
- (void)finish {
  // The set holds the only strong reference, so keep one here across the removal.
  MagicalSharingDelegate* keepAlive = self;
  void (^block)(void) = keepAlive.completion;
  keepAlive.completion = nil;
  keepAlive.activePicker = nil;
  if (block) block();
  [gSharingDelegates removeObject:keepAlive];
}

- (id<NSSharingServiceDelegate>)sharingServicePicker:(NSSharingServicePicker *)sharingServicePicker
                           delegateForSharingService:(NSSharingService *)sharingService {
  return self;
}

- (void)sharingServicePicker:(NSSharingServicePicker *)sharingServicePicker didChooseSharingService:(NSSharingService *)sharingService {
  // A nil service means the sheet closed without a choice, so nothing will read the
  // items and the caller can have them back now.
  if (!sharingService) [self finish];
}

- (void)sharingService:(NSSharingService *)sharingService didShareItems:(NSArray *)items {
  [self finish];
}

- (void)sharingService:(NSSharingService *)sharingService didFailToShareItems:(NSArray *)items error:(NSError *)error {
  [self finish];
}
@end

// JS: showSharingPicker(nativeWindowHandle: Buffer, items: string[], onFinished?: () => void)
static Napi::Value ShowSharingPicker(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsBuffer() || !info[1].IsArray()) {
    Napi::TypeError::New(env, "Expected (nativeWindowHandle: Buffer, items: string[])")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  // Fires once the chosen service has read the items, or once the sheet closes with
  // nothing chosen. Unref'd, so a picker the user walks away from cannot keep the
  // process alive.
  std::shared_ptr<Napi::ThreadSafeFunction> tsfn;
  if (info.Length() >= 3 && info[2].IsFunction()) {
    tsfn = std::make_shared<Napi::ThreadSafeFunction>(Napi::ThreadSafeFunction::New(
      env, info[2].As<Napi::Function>(), "MagicalSharingCompletion", 0, 1));
    tsfn->Unref(env);
  }

  void (^completion)(void) = nil;
  if (tsfn) {
    completion = ^{
      tsfn->NonBlockingCall([](Napi::Env, Napi::Function jsCallback) { jsCallback.Call({}); });
      tsfn->Release();
    };
  }

  Napi::Buffer<void*> buf = info[0].As<Napi::Buffer<void*>>();
  void* nsViewPtr = *reinterpret_cast<void**>(buf.Data());
  NSView* contentView = (__bridge NSView*)nsViewPtr;
  NSWindow* window = contentView.window;
  if (!window) {
    if (completion) completion();
    return env.Undefined();
  }

  Napi::Array itemsArray = info[1].As<Napi::Array>();
  NSMutableArray* shareItems = [NSMutableArray array];
  for (uint32_t i = 0; i < itemsArray.Length(); i++) {
    Napi::Value v = itemsArray.Get(i);
    if (!v.IsString()) continue;
    std::string s = v.As<Napi::String>().Utf8Value();
    NSString* nsStr = [NSString stringWithUTF8String:s.c_str()];
    if ([nsStr hasPrefix:@"http://"] || [nsStr hasPrefix:@"https://"]) {
      NSURL* url = [NSURL URLWithString:nsStr];
      if (url) [shareItems addObject:url];
    } else if ([nsStr hasPrefix:@"/"] || [nsStr hasPrefix:@"file://"]) {
      NSURL* url = [nsStr hasPrefix:@"file://"]
        ? [NSURL URLWithString:nsStr]
        : [NSURL fileURLWithPath:nsStr];
      if (url) [shareItems addObject:url];
    } else {
      [shareItems addObject:nsStr];
    }
  }

  if (shareItems.count == 0) {
    if (completion) completion();
    return env.Undefined();
  }

  dispatch_async(dispatch_get_main_queue(), ^{
    if (!gSharingDelegates) {
      gSharingDelegates = [NSMutableSet set];
    }
    MagicalSharingDelegate* delegate = [[MagicalSharingDelegate alloc] init];
    delegate.completion = completion;
    [gSharingDelegates addObject:delegate];

    NSSharingServicePicker* picker = [[NSSharingServicePicker alloc] initWithItems:shareItems];
    picker.delegate = delegate;
    delegate.activePicker = picker;

    NSPoint screenLoc = [NSEvent mouseLocation];
    NSRect screenRect = NSMakeRect(screenLoc.x, screenLoc.y, 1, 1);
    NSRect windowRect = [window convertRectFromScreen:screenRect];
    NSPoint viewPoint = [contentView convertPoint:windowRect.origin fromView:nil];
    NSRect anchorRect;
    if (NSPointInRect(viewPoint, contentView.bounds)) {
      anchorRect = NSMakeRect(viewPoint.x, viewPoint.y, 1, 1);
    } else {
      anchorRect = NSMakeRect(contentView.bounds.size.width - 150, contentView.bounds.size.height - 10, 1, 1);
    }

    [picker showRelativeToRect:anchorRect ofView:contentView preferredEdge:NSRectEdgeMinY];
  });

  return env.Undefined();
}

// JS: updateDockDate(day: number, month: string, dayOfWeek?: string)
static Napi::Value UpdateDockDate(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsString()) {
    Napi::TypeError::New(env, "Expected (day: number, month: string, [dayOfWeek: string])")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  int day = info[0].As<Napi::Number>().Int32Value();
  std::string month = info[1].As<Napi::String>().Utf8Value();
  std::string dow = (info.Length() >= 3 && info[2].IsString())
    ? info[2].As<Napi::String>().Utf8Value()
    : "";

  if (fn_update_dock_date) {
    fn_update_dock_date(day, month.c_str(), dow.empty() ? nullptr : dow.c_str());
  }

  return env.Undefined();
}

// JS: setDockBadge(badge: string | null)
static Napi::Value SetDockBadge(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1) {
    Napi::TypeError::New(env, "Expected (badge: string | null)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  if (info[0].IsNull() || info[0].IsUndefined()) {
    if (fn_set_dock_badge) fn_set_dock_badge(nullptr);
  } else if (info[0].IsString()) {
    std::string badge = info[0].As<Napi::String>().Utf8Value();
    if (fn_set_dock_badge) fn_set_dock_badge(badge.c_str());
  }

  return env.Undefined();
}

// JS: updateDockSvg(svgXml: string)
static Napi::Value UpdateDockSvg(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (svgXml: string)")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string svg = info[0].As<Napi::String>().Utf8Value();
  if (fn_update_dock_svg) {
    fn_update_dock_svg(svg.c_str());
  }

  return env.Undefined();
}

// JS: hasApplicationForUrl(url: string) -> boolean
//
// Answered here in Objective-C++ rather than through the Swift dylib: AppKit is already
// linked into the addon, and a LaunchServices lookup needs nothing the dylib holds.
static Napi::Value HasApplicationForUrl(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (url: string)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string urlString = info[0].As<Napi::String>().Utf8Value();
  // LaunchServices logs a CoreFoundation warning for a URL carrying no scheme, so a string
  // that is not a URL is answered here rather than passed on.
  NSURL* url = [NSURL URLWithString:[NSString stringWithUTF8String:urlString.c_str()]];
  if (!url || !url.scheme) return Napi::Boolean::New(env, false);

  NSURL* application = [[NSWorkspace sharedWorkspace] URLForApplicationToOpenURL:url];
  return Napi::Boolean::New(env, application != nil);
}

// JS: reloadWidgets()
// WidgetCenter works out which widgets to reload from the calling process's
// bundle identity, and BaseBoard verifies that the process executable matches
// CFBundleExecutable in Info.plist. Only the Electron main process qualifies.
static Napi::Value ReloadWidgets(const Napi::CallbackInfo& info) {
  if (fn_reload_widgets) fn_reload_widgets();
  return info.Env().Undefined();
}

// JS: appGroupIdentifier() -> string | null
// The App Group this build is entitled for, read out of its own signature. The
// team prefix is only known to the certificate that signed the app, so asking
// the signature is what lets a build on any Apple ID find its container.
// Returns null on an unsigned or ad-hoc build, which carries no entitlements.
static Napi::Value AppGroupIdentifier(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_app_group_identifier) return env.Null();

  char* groupId = fn_app_group_identifier();
  if (!groupId) return env.Null();

  Napi::Value result = Napi::String::New(env, groupId);
  free(groupId);  // strdup'd on the Swift side
  return result;
}

// JS: groupContainerPath(groupId) -> string | null
// Creating the container is the point, not just resolving a path: only
// containermanagerd makes a directory the sandboxed extension can open, and it
// does that in response to this call. Returns null when the process carries no
// entitlement for the group.
static Napi::Value GroupContainerPath(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_group_container_path || info.Length() < 1 || !info[0].IsString()) {
    return env.Null();
  }

  std::string groupId = info[0].As<Napi::String>().Utf8Value();
  char* path = fn_group_container_path(groupId.c_str());
  if (!path) return env.Null();

  Napi::Value result = Napi::String::New(env, path);
  free(path);
  return result;
}

// JS: localCacheKey() -> string | null
// The base64 of the 32-byte key the local cache files are encrypted under,
// created in the keychain on first use. Base64 because the key is random bytes
// and a C string stops at the first NUL. Returns null on a build that carries
// no keychain access group, which is every unsigned or ad-hoc one.
static Napi::Value LocalCacheKey(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_local_cache_key) return env.Null();

  char* keyBase64 = fn_local_cache_key();
  if (!keyBase64) return env.Null();

  Napi::Value result = Napi::String::New(env, keyBase64);
  free(keyBase64);  // strdup'd on the Swift side
  return result;
}

// JS: sidebarAttach(nativeWindowHandle: Buffer)
static Napi::Value SidebarAttach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_sidebar_attach) return env.Undefined();
  if (info.Length() < 1 || !info[0].IsBuffer()) return env.Undefined();
  Napi::Buffer<void*> buf = info[0].As<Napi::Buffer<void*>>();
  void* nsViewPtr = *reinterpret_cast<void**>(buf.Data());
  fn_sidebar_attach(nsViewPtr);
  return env.Undefined();
}

// JS: sidebarSetVisible(visible: boolean, animated: boolean): number
static Napi::Value SidebarSetVisible(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_sidebar_set_visible) return env.Undefined();
  bool visible = info.Length() > 0 && info[0].IsBoolean() ? info[0].As<Napi::Boolean>().Value() : true;
  bool animated = info.Length() > 1 && info[1].IsBoolean() ? info[1].As<Napi::Boolean>().Value() : true;
  double targetWidth = fn_sidebar_set_visible(visible, animated);
  return Napi::Number::New(env, targetWidth);
}

// JS: sidebarUpdateData(json: string)
static Napi::Value SidebarUpdateData(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_sidebar_update_data) return env.Undefined();
  if (info.Length() < 1 || !info[0].IsString()) return env.Undefined();
  std::string json = info[0].As<Napi::String>().Utf8Value();
  fn_sidebar_update_data(json.c_str());
  return env.Undefined();
}

// JS: sidebarSetViewMode(mode: string, anchorDate?: string, firstWeekday?: number)
static Napi::Value SidebarSetViewMode(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_sidebar_set_view_mode) return env.Undefined();
  if (info.Length() < 1 || !info[0].IsString()) return env.Undefined();
  std::string mode = info[0].As<Napi::String>().Utf8Value();
  std::string anchor = (info.Length() > 1 && info[1].IsString()) ? info[1].As<Napi::String>().Utf8Value() : "";
  int firstWeekday = 0;
  if (info.Length() > 2 && info[2].IsNumber()) {
    double raw = info[2].As<Napi::Number>().DoubleValue();
    if (raw >= 1 && raw <= 7) firstWeekday = static_cast<int>(raw);
  }
  fn_sidebar_set_view_mode(mode.c_str(), anchor.empty() ? nullptr : anchor.c_str(), firstWeekday);
  return env.Undefined();
}

// JS: sidebarSetTransparency(transparent: boolean, isDark: boolean)
static Napi::Value SidebarSetTransparency(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_sidebar_set_transparency) return env.Undefined();
  bool transparent = info.Length() > 0 && info[0].IsBoolean() ? info[0].As<Napi::Boolean>().Value() : true;
  bool isDark = info.Length() > 1 && info[1].IsBoolean() ? info[1].As<Napi::Boolean>().Value() : true;
  fn_sidebar_set_transparency(transparent, isDark);
  return env.Undefined();
}

// JS: sidebarSetScrollPosition(hour: number, hourHeight: number, gridTop?: number, gridHeight?: number, cardTop?: number)
static Napi::Value SidebarSetScrollPosition(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!fn_sidebar_set_scroll_position) return env.Undefined();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber()) return env.Undefined();
  double hour = info[0].As<Napi::Number>().DoubleValue();
  double hourHeight = info[1].As<Napi::Number>().DoubleValue();
  double gridTop = info.Length() > 2 && info[2].IsNumber() ? info[2].As<Napi::Number>().DoubleValue() : 148.0;
  double gridHeight = info.Length() > 3 && info[3].IsNumber() ? info[3].As<Napi::Number>().DoubleValue() : 600.0;
  double cardTop = info.Length() > 4 && info[4].IsNumber() ? info[4].As<Napi::Number>().DoubleValue() : 64.0;
  fn_sidebar_set_scroll_position(hour, hourHeight, gridTop, gridHeight, cardTop);
  return env.Undefined();
}

// JS: setTrayCallback(callback: (method, paramsJson) => void)
static Napi::Value SetTrayCallback(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsFunction()) {
    Napi::TypeError::New(env, "Expected (callback: function)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  // One callback slot: a second registration would leave the first ThreadSafeFunction
  // unreleased and the first handler unreachable.
  if (trayTsfn) return env.Undefined();

  trayTsfn = Napi::ThreadSafeFunction::New(
    env, info[0].As<Napi::Function>(), "MagicalTrayEvent", 0, 1);

  if (fn_tray_set_callback) fn_tray_set_callback(trayEventBridge);

  return env.Undefined();
}

// JS: setSettingsCallback(callback: (method, paramsJson) => void)
static Napi::Value SetSettingsCallback(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsFunction()) {
    Napi::TypeError::New(env, "Expected (callback: function)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  // One callback slot, for the reason `setTrayCallback` has one.
  if (settingsTsfn) return env.Undefined();

  // max_queue_size 0 is unbounded, and that is load-bearing: `settingsEventBridge` runs on
  // this same thread and uses BlockingCall, which would wait for room the caller is blocking.
  settingsTsfn = Napi::ThreadSafeFunction::New(
    env, info[0].As<Napi::Function>(), "MagicalSettingsEvent", 0, 1);

  if (fn_settings_set_callback) fn_settings_set_callback(settingsEventBridge);

  return env.Undefined();
}

// JS: settingsShow(json: string)
static Napi::Value SettingsShow(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (json: string)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string json = info[0].As<Napi::String>().Utf8Value();
  if (fn_settings_show) fn_settings_show(json.c_str());
  return env.Undefined();
}

// JS: settingsUpdate(json: string)
static Napi::Value SettingsUpdate(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (json: string)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string json = info[0].As<Napi::String>().Utf8Value();
  if (fn_settings_update) fn_settings_update(json.c_str());
  return env.Undefined();
}

// JS: trayCreate()
static Napi::Value TrayCreate(const Napi::CallbackInfo& info) {
  if (fn_tray_create) fn_tray_create();
  return info.Env().Undefined();
}

// JS: trayUpdate(json: string)
static Napi::Value TrayUpdate(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (json: string)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string json = info[0].As<Napi::String>().Utf8Value();
  if (fn_tray_update) fn_tray_update(json.c_str());

  return env.Undefined();
}

// JS: trayDestroy()
static Napi::Value TrayDestroy(const Napi::CallbackInfo& info) {
  if (fn_tray_destroy) fn_tray_destroy();
  return info.Env().Undefined();
}

// JS: setFocusCallback(callback: () => void)
static Napi::Value SetFocusCallback(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsFunction()) {
    Napi::TypeError::New(env, "Expected (callback: function)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  if (focusTsfn) return env.Undefined();

  focusTsfn = Napi::ThreadSafeFunction::New(
    env, info[0].As<Napi::Function>(), "MagicalFocusChanged", 0, 1);

  if (fn_focus_set_callback) fn_focus_set_callback(focusChangedBridge);

  return env.Undefined();
}

// JS: focusWatch(notificationName: string)
static Napi::Value FocusWatch(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "Expected (notificationName: string)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::string name = info[0].As<Napi::String>().Utf8Value();
  if (fn_focus_watch) fn_focus_watch(name.c_str());
  return env.Undefined();
}

// JS: setLogSink(callback: (level, category, message) => void)
static Napi::Value SetLogSink(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsFunction()) {
    Napi::TypeError::New(env, "Expected (callback: function)").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  std::lock_guard<std::mutex> held(logMutex);

  // One slot: a second registration would leave the first ThreadSafeFunction unreleased.
  if (logTsfn) return env.Undefined();

  if (!fn_set_log_sink) {
    Napi::Error::New(env, "The toolbar dylib exports no app_log_set_sink")
      .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  logTsfn = Napi::ThreadSafeFunction::New(
    env, info[0].As<Napi::Function>(), "MagicalAppLog", 0, 1);

  fn_set_log_sink(appLogBridge);

  return env.Undefined();
}

// JS: closeLogSink()
//
// Called on quit, once the surfaces have been told to tear down. The dylib stops queueing
// first; then the queue is released, which still delivers the lines already in it. Releasing
// takes the thread count to zero, so the handle is finished afterwards, and `logClosed` is
// what keeps a late line from reaching it.
static Napi::Value CloseLogSink(const Napi::CallbackInfo& info) {
  std::lock_guard<std::mutex> held(logMutex);
  if (logClosed || !logTsfn) return info.Env().Undefined();

  logClosed = true;
  if (fn_clear_log_sink) fn_clear_log_sink();
  logTsfn.Release();

  return info.Env().Undefined();
}

Napi::Object InitAll(Napi::Env env, Napi::Object exports) {
  exports.Set("init", Napi::Function::New(env, Init));
  exports.Set("attach", Napi::Function::New(env, Attach));
  exports.Set("detach", Napi::Function::New(env, Detach));
  exports.Set("updateAccounts", Napi::Function::New(env, UpdateAccounts));
  exports.Set("updateInvites", Napi::Function::New(env, UpdateInvites));
  exports.Set("updateLabels", Napi::Function::New(env, UpdateLabels));
  exports.Set("runCustomization", Napi::Function::New(env, RunCustomization));
  exports.Set("setItemEnabled", Napi::Function::New(env, SetItemEnabled));
  exports.Set("setDateLock", Napi::Function::New(env, SetDateLock));
  exports.Set("setShareUrl", Napi::Function::New(env, SetShareUrl));
  exports.Set("showSharingPicker", Napi::Function::New(env, ShowSharingPicker));
  exports.Set("updateDockDate", Napi::Function::New(env, UpdateDockDate));
  exports.Set("updateDockSvg", Napi::Function::New(env, UpdateDockSvg));
  exports.Set("setDockBadge", Napi::Function::New(env, SetDockBadge));
  exports.Set("hasApplicationForUrl", Napi::Function::New(env, HasApplicationForUrl));
  exports.Set("reloadWidgets", Napi::Function::New(env, ReloadWidgets));
  exports.Set("groupContainerPath", Napi::Function::New(env, GroupContainerPath));
  exports.Set("appGroupIdentifier", Napi::Function::New(env, AppGroupIdentifier));
  exports.Set("localCacheKey", Napi::Function::New(env, LocalCacheKey));
  exports.Set("sidebarAttach", Napi::Function::New(env, SidebarAttach));
  exports.Set("sidebarSetVisible", Napi::Function::New(env, SidebarSetVisible));
  exports.Set("sidebarUpdateData", Napi::Function::New(env, SidebarUpdateData));
  exports.Set("sidebarSetViewMode", Napi::Function::New(env, SidebarSetViewMode));
  exports.Set("sidebarSetTransparency", Napi::Function::New(env, SidebarSetTransparency));
  exports.Set("sidebarSetScrollPosition", Napi::Function::New(env, SidebarSetScrollPosition));
  exports.Set("setTrayCallback", Napi::Function::New(env, SetTrayCallback));
  exports.Set("trayCreate", Napi::Function::New(env, TrayCreate));
  exports.Set("trayUpdate", Napi::Function::New(env, TrayUpdate));
  exports.Set("trayDestroy", Napi::Function::New(env, TrayDestroy));
  exports.Set("setSettingsCallback", Napi::Function::New(env, SetSettingsCallback));
  exports.Set("settingsShow", Napi::Function::New(env, SettingsShow));
  exports.Set("settingsUpdate", Napi::Function::New(env, SettingsUpdate));
  exports.Set("setFocusCallback", Napi::Function::New(env, SetFocusCallback));
  exports.Set("focusWatch", Napi::Function::New(env, FocusWatch));
  exports.Set("setLogSink", Napi::Function::New(env, SetLogSink));
  exports.Set("closeLogSink", Napi::Function::New(env, CloseLogSink));
  return exports;
}

NODE_API_MODULE(magical_addon, InitAll)
