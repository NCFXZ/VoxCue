#import <AppKit/AppKit.h>
#include <node_api.h>
#include <cstring>
#include <cmath>
#include <initializer_list>

// AppKit hit testing and optional local mouse input in the owned synthetic BrowserWindow.
// No global input, screen capture, permissions or other application's windows.
static napi_value probe(napi_env env, napi_callback_info info) {
    napi_value args[3], result;
    size_t count = 3, length = 0;
    void *bytes = nullptr, *address = nullptr;
    void *click = nullptr;
    double x = 0, y = 0;
    napi_get_cb_info(env, info, &count, args, nullptr, &click);
    if (count != 3 || napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok ||
        length != sizeof(void *) || napi_get_value_double(env, args[1], &x) != napi_ok ||
        napi_get_value_double(env, args[2], &y) != napi_ok) {
        napi_throw_type_error(env, nullptr, "Expected owned native handle and content point");
        return nullptr;
    }
    memcpy(&address, bytes, sizeof(address));
    NSView *view = (__bridge NSView *)address;
    NSView *content = view.window.contentView;
    NSView *root = content.superview ?: content;
    if (!NSThread.isMainThread || !content || ![NSApp.windows containsObject:view.window] ||
        !std::isfinite(x) || !std::isfinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
        napi_throw_type_error(env, nullptr, "Expected a point in this process's own content view");
        return nullptr;
    }
    NSPoint point = NSMakePoint(x * content.bounds.size.width,
        (content.isFlipped ? y : 1 - y) * content.bounds.size.height);
    NSView *hit = [root hitTest:[content convertPoint:point toView:root.superview]];
    NSView *contentHit = [content hitTest:[content convertPoint:point toView:content.superview]];
    NSWindow *window = view.window;
    if (click) {
        NSPoint local = [content convertPoint:point toView:nil];
        NSPoint screen = [window convertPointToScreen:local];
        if (!window.isVisible || !window.isKeyWindow || window.attachedSheet ||
            [NSWindow windowNumberAtPoint:screen belowWindowWithWindowNumber:0] != window.windowNumber) {
            napi_throw_error(env, nullptr, "The input point must belong to the front owned test window");
            return nullptr;
        }
        // Queue the release before dispatching the press: a native tracking loop
        // must be able to consume it without returning to the JS event loop first.
        for (NSEventType type : {NSEventTypeLeftMouseUp, NSEventTypeLeftMouseDown}) {
            NSEvent *event = [NSEvent mouseEventWithType:type location:local modifierFlags:0
                timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil
                eventNumber:1 clickCount:1 pressure:type == NSEventTypeLeftMouseDown ? 1 : 0];
            [NSApp postEvent:event atStart:YES];
        }
    }
    NSDictionary *state = @{@"nativeHit": @(hit != nil),
                            @"hitClass": hit ? NSStringFromClass(hit.class) : @"",
                            @"contentHitClass": contentHit ? NSStringFromClass(contentHit.class) : @"",
                            @"windowNumber": @(window.windowNumber),
                            @"contentReceivesMouse": @(contentHit != nil)};
    NSData *json = [NSJSONSerialization dataWithJSONObject:state options:0 error:nil];
    napi_create_string_utf8(env, (const char *)json.bytes, json.length, &result);
    return result;
}
static napi_value init(napi_env env, napi_value exports) {
    napi_value function;
    napi_create_function(env, "probe", NAPI_AUTO_LENGTH, probe, nullptr, &function);
    napi_set_named_property(env, exports, "probe", function);
    static bool click = true;
    napi_create_function(env, "click", NAPI_AUTO_LENGTH, probe, &click, &function);
    napi_set_named_property(env, exports, "click", function);
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
