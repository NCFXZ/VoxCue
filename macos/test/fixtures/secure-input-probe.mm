#import <AppKit/AppKit.h>
#include <node_api.h>
#include <cstring>
#include <cmath>

@interface SyntheticFlippedOwner : NSView
@end
@implementation SyntheticFlippedOwner
- (BOOL)isFlipped { return YES; }
@end
static __weak NSView *fixtureOwner;

static NSView *findView(NSView *view, void *address) {
    if ((__bridge void *)view == address) return view;
    for (NSView *child in view.subviews) {
        NSView *found = findView(child, address);
        if (found) return found;
    }
    return nil;
}
static NSView *ownedView(napi_env env, napi_value handle) {
    void *bytes = nullptr, *address = nullptr; size_t length = 0;
    if (![NSThread isMainThread] || napi_get_buffer_info(env, handle, &bytes, &length) != napi_ok ||
        length != sizeof(address)) return nil;
    memcpy(&address, bytes, sizeof(address));
    if (!address) return nil;
    for (NSWindow *window in NSApp.windows) {
        NSView *view = findView(window.contentView, address);
        if (view) return view;
    }
    return nil;
}

// Test-only AppKit inspection, scoped to a fixed synthetic control in this process.
static NSTextField *findField(NSView *view, NSString *label) {
    if ([view isKindOfClass:NSTextField.class] && [view.accessibilityLabel isEqual:label])
        return (NSTextField *)view;
    for (NSView *child in view.subviews) {
        NSTextField *field = findField(child, label);
        if (field) return field;
    }
    return nil;
}
static napi_value probe(napi_env env, napi_callback_info info) {
    char action[20], labelBytes[100]; napi_value args[5], result;
    size_t count = 5, length = 0;
    napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    if (count < 1 || napi_get_value_string_utf8(env, args[0], action, sizeof(action), &length) != napi_ok) {
        napi_throw_error(env, nullptr, "Invalid fixture action"); return nullptr;
    }
    NSString *label = @"Synthetic API key";
    if (count >= 2) {
        if (napi_get_value_string_utf8(env, args[1], labelBytes, sizeof(labelBytes), &length) != napi_ok ||
            length >= sizeof(labelBytes)) {
            napi_throw_error(env, nullptr, "Invalid synthetic label"); return nullptr;
        }
        label = [NSString stringWithUTF8String:labelBytes];
    }
    NSView *root = count >= 3 ? ownedView(env, args[2]) : NSApp.keyWindow.contentView;
    if (count >= 3 && !root) {
        napi_throw_error(env, nullptr, "Owned synthetic window is unavailable"); return nullptr;
    }
    if (!strcmp(action, "flipped-owner") || !strcmp(action, "unflipped-owner")) {
        if (count != 3 || fixtureOwner) { napi_throw_error(env, nullptr, "Expected one test owner"); return nullptr; }
        NSView *view = !strcmp(action, "flipped-owner") ? [SyntheticFlippedOwner new] : [NSView new];
        view.frame = root.bounds;
        [view setBoundsOrigin:NSMakePoint(7, 11)];
        [root addSubview:view];
        fixtureOwner = view;
        void *address = (__bridge void *)view;
        napi_create_buffer_copy(env, sizeof(address), &address, nullptr, &result);
        return result;
    } else if (!strcmp(action, "retire-owner") && count == 3 && root == fixtureOwner) {
        [root removeFromSuperview];
        fixtureOwner = nil;
        return nullptr;
    }
    NSTextField *field = findField(root, label);
    NSTextView *editor = (NSTextView *)field.currentEditor;
    NSView *clip = field.superview, *owner = clip.superview;
    NSString *state = !field ? @"closed" : field.isHiddenOrHasHiddenAncestor ? @"hidden" :
        [field isKindOfClass:NSSecureTextField.class] ? @"masked" : @"visible";
    if (!strcmp(action, "geometry")) {
        NSRect bounds = owner.bounds, frame = [field convertRect:field.bounds toView:owner];
        auto top = [&](NSRect rect) {
            return owner.isFlipped ? NSMinY(rect) - NSMinY(bounds) : NSMaxY(bounds) - NSMaxY(rect);
        };
        NSColor *ink = [field.textColor colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
        NSDictionary *geometry = @{@"state": state,
            @"x": @(NSMinX(frame) - NSMinX(bounds)),
            @"y": @(top(frame)),
            @"width": @(NSWidth(frame)), @"height": @(NSHeight(frame)),
            @"clip": @{@"x": @(NSMinX(clip.frame) - NSMinX(bounds)), @"y": @(top(clip.frame)),
                @"width": @(NSWidth(clip.frame)), @"height": @(NSHeight(clip.frame))},
            @"font": @(field.font.pointSize), @"dark": @([field.appearance.name isEqual:NSAppearanceNameDarkAqua]),
            @"length": @((editor.string ?: field.stringValue).length),
            @"focused": @(editor && field.window.firstResponder == editor),
            @"transparent": @(!field.drawsBackground),
            @"foreground": @((lround(ink.redComponent * 255) << 16) |
                (lround(ink.greenComponent * 255) << 8) | lround(ink.blueComponent * 255)),
            @"backingScale": @(field.window.backingScaleFactor)};
        NSData *json = [NSJSONSerialization dataWithJSONObject:geometry options:0 error:nil];
        napi_create_string_utf8(env, (const char *)json.bytes, json.length, &result);
        return result;
    } else if (!strcmp(action, "hit") || !strcmp(action, "click")) {
        double x, y;
        if (count != 5 || !field || napi_get_value_double(env, args[3], &x) != napi_ok ||
            napi_get_value_double(env, args[4], &y) != napi_ok || !std::isfinite(x) || !std::isfinite(y)) {
            napi_throw_error(env, nullptr, "Invalid owned input point"); return nullptr;
        }
        NSRect bounds = owner.bounds;
        NSPoint point = NSMakePoint(NSMinX(bounds) + x, owner.isFlipped ? NSMinY(bounds) + y : NSMaxY(bounds) - y);
        NSWindow *window = owner.window;
        NSView *surface = window.contentView;
        NSView *hit = [surface hitTest:[owner convertPoint:point toView:surface.superview]];
        if (!strcmp(action, "click")) {
            auto event = [&](NSEventType type) {
                return [NSEvent mouseEventWithType:type location:[owner convertPoint:point toView:nil] modifierFlags:0
                    timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil
                    eventNumber:1 clickCount:1 pressure:type == NSEventTypeLeftMouseDown ? 1 : 0];
            };
            // A text control may run a tracking loop until mouse-up.
            [NSApp postEvent:event(NSEventTypeLeftMouseUp) atStart:YES];
            [window sendEvent:event(NSEventTypeLeftMouseDown)];
        }
        napi_get_boolean(env, hit == clip || [hit isDescendantOf:clip], &result);
        return result;
    } else if (!strcmp(action, "type")) {
        if (!editor) { napi_throw_error(env, nullptr, "Synthetic field has no editor"); return nullptr; }
        [editor insertText:@"synthetic-api-key" replacementRange:editor.selectedRange];
    } else if (!strcmp(action, "focus")) {
        [field.window makeFirstResponder:field];
    } else if (!strcmp(action, "tab") || !strcmp(action, "backtab") || !strcmp(action, "escape") || !strcmp(action, "enter")) {
        if (!editor) { napi_throw_error(env, nullptr, "Synthetic field lost focus"); return nullptr; }
        SEL command = @selector(insertNewline:);
        if (!strcmp(action, "tab")) command = @selector(insertTab:);
        if (!strcmp(action, "backtab")) command = @selector(insertBacktab:);
        if (!strcmp(action, "escape")) command = @selector(cancelOperation:);
        [editor doCommandBySelector:command];
    }
    napi_create_string_utf8(env, state.UTF8String, NAPI_AUTO_LENGTH, &result);
    return result;
}
static napi_value init(napi_env env, napi_value exports) {
    napi_value function; napi_create_function(env, "probe", NAPI_AUTO_LENGTH, probe, nullptr, &function);
    napi_set_named_property(env, exports, "probe", function); return exports;
}
NAPI_MODULE(voxcue_secure_input_probe, init)
