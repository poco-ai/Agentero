//! Exclude floating DOM controls from both drawing and hit testing. Coordinates
//! are logical pixels relative to the webview, with a top-left origin.
use super::ValidatedBounds;
use wry::WebView;

#[cfg(target_os = "macos")]
pub(super) use macos::Host;

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::{define_class, msg_send, rc::Retained, ClassType, DefinedClass, MainThreadOnly};
    use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
    use objc2_core_graphics::CGMutablePath;
    use objc2_foundation::{NSPoint, NSPointInRect, NSRect, NSSize};
    use objc2_quartz_core::CAShapeLayer;
    use std::{cell::RefCell, ptr};
    use wry::WebViewExtMacOS;

    define_class!(
        #[unsafe(super(NSView))]
        #[ivars = RefCell<Vec<NSRect>>]
        struct AgenteroBrowserHost;

        impl AgenteroBrowserHost {
            #[unsafe(method_id(hitTest:))]
            fn hit_test(&self, point: NSPoint) -> Option<Retained<NSView>> {
                // SAFETY: AppKit is dispatching a hit test on the main thread.
                let parent = unsafe { self.superview() };
                let local = self.convertPoint_fromView(point, parent.as_deref());
                if self.ivars().borrow().iter().any(|r| NSPointInRect(local, *r)) {
                    None
                } else {
                    // The transparent host must never intercept the app outside its child.
                    let hit: Option<Retained<NSView>> = unsafe { msg_send![super(self), hitTest: point] };
                    hit.filter(|view| !ptr::eq(self.as_super(), &**view))
                }
            }
        }
    );

    pub(in super::super) struct Host(Retained<AgenteroBrowserHost>);

    impl Host {
        pub(in super::super) fn new(view: &WebView) -> Result<Self, String> {
            let web = view.webview();
            // SAFETY: Wry attached this child view to the live window on this thread.
            let parent = unsafe { web.superview() }.ok_or("Missing browser parent")?;
            // Match the existing parent's dimensions so Wry can keep positioning
            // the child using window coordinates, even while a mask is present.
            let host = AgenteroBrowserHost::alloc(web.mtm()).set_ivars(RefCell::default());
            let host: Retained<AgenteroBrowserHost> =
                unsafe { msg_send![super(host), initWithFrame: parent.bounds()] };
            host.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );
            host.setWantsLayer(true);
            parent.addSubview(&host);
            host.addSubview(&web);
            Ok(Self(host))
        }

        pub(in super::super) fn set(
            &self,
            view: &WebView,
            overlays: &[ValidatedBounds],
        ) -> Result<(), String> {
            let layer = self.0.layer().ok_or("No browser clipping layer")?;
            if overlays.is_empty() {
                unsafe { layer.setMask(None) };
                self.0.ivars().borrow_mut().clear();
                return Ok(());
            }
            let frame = view.webview().frame();
            let holes: Vec<_> = overlays
                .iter()
                .map(|r| {
                    NSRect::new(
                        NSPoint::new(frame.origin.x + r.x, frame.max().y - r.y - r.height),
                        NSSize::new(r.width, r.height),
                    )
                })
                .collect();
            let path = CGMutablePath::new();
            for rect in visible_rects(frame, &holes) {
                // SAFETY: the new path is exclusively owned and uses the identity transform.
                unsafe { CGMutablePath::add_rect(Some(&path), ptr::null(), rect) };
            }
            let mask = CAShapeLayer::layer();
            mask.setFrame(layer.bounds());
            mask.setPath(Some(&path));
            // SAFETY: a dedicated mask has no superlayer and is retained by this layer.
            unsafe { layer.setMask(Some(&mask)) };
            self.0.ivars().replace(holes);
            Ok(())
        }
    }

    impl Drop for Host {
        fn drop(&mut self) {
            self.0.removeFromSuperview();
        }
    }

    // Subtract each toast from the remaining pieces. Overlapping toasts must
    // not punch a second hole through each other as an even-odd fill would.
    fn visible_rects(frame: NSRect, holes: &[NSRect]) -> Vec<NSRect> {
        let mut visible = vec![frame];
        for hole in holes {
            let mut next = Vec::new();
            for r in visible {
                let (lo, hi) = (r.min(), r.max());
                let x = hole.min().x.max(lo.x);
                let y = hole.min().y.max(lo.y);
                let right = hole.max().x.min(hi.x);
                let top = hole.max().y.min(hi.y);
                if right <= x || top <= y {
                    next.push(r);
                    continue;
                }
                let mut add = |x, y, w, h| {
                    if w > 0.0 && h > 0.0 {
                        next.push(NSRect::new(NSPoint::new(x, y), NSSize::new(w, h)));
                    }
                };
                add(lo.x, lo.y, r.size.width, y - lo.y);
                add(lo.x, top, r.size.width, hi.y - top);
                add(lo.x, y, x - lo.x, top - y);
                add(right, y, hi.x - right, top - y);
            }
            visible = next;
        }
        visible
    }
}

#[cfg(target_os = "windows")]
pub(super) fn set(
    view: &WebView,
    bounds: ValidatedBounds,
    overlays: &[ValidatedBounds],
) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::RECT,
        Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF},
        UI::WindowsAndMessaging::GetClientRect,
    };
    use wry::WebViewExtWindows;

    // Wry's child HWND is borderless. Derive the logical-to-client scale from
    // its current size so clipping follows the window across monitors.
    let hwnd = view.hwnd().0;
    // SAFETY: this live child belongs to the calling UI thread. SetWindowRgn
    // takes ownership of a region on success only.
    unsafe {
        if overlays.is_empty() {
            return (SetWindowRgn(hwnd, std::ptr::null_mut(), 1) != 0)
                .then_some(())
                .ok_or_else(|| "Could not clear browser clipping".into());
        }
        let mut client = RECT::default();
        if GetClientRect(hwnd, &mut client) == 0 || client.right <= 0 || client.bottom <= 0 {
            return Err("Missing browser client area".into());
        }
        let sx = f64::from(client.right) / bounds.width;
        let sy = f64::from(client.bottom) / bounds.height;
        let region = CreateRectRgn(0, 0, client.right, client.bottom);
        if region.is_null() {
            return Err("Could not create browser region".into());
        }
        for r in overlays {
            let hole = CreateRectRgn(
                (r.x * sx).floor() as i32,
                (r.y * sy).floor() as i32,
                ((r.x + r.width) * sx).ceil() as i32,
                ((r.y + r.height) * sy).ceil() as i32,
            );
            let ok = !hole.is_null() && CombineRgn(region, region, hole, RGN_DIFF) != 0;
            if !hole.is_null() {
                DeleteObject(hole);
            }
            if !ok {
                DeleteObject(region);
                return Err("Could not subtract browser overlay".into());
            }
        }
        if SetWindowRgn(hwnd, region, 1) == 0 {
            DeleteObject(region);
            return Err("Could not clip browser".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn set(
    view: &WebView,
    bounds: ValidatedBounds,
    overlays: &[ValidatedBounds],
) -> Result<(), String> {
    use cairo::{RectangleInt, Region};
    use gtk::prelude::*;
    use wry::WebViewExtUnix;

    let widget = view.webview();
    let display = widget.display();
    if !widget.has_window() || !display.supports_shapes() || !display.supports_input_shapes() {
        return Err("Window regions are unavailable on this display".into());
    }
    // GtkOverlay gives each overlay child a private window. Restrict that
    // window too, never the shared window behind the whole workspace.
    let slot = widget.parent_window().ok_or("Missing browser window")?;
    let parent = widget
        .parent()
        .and_then(|v| v.downcast::<gtk::Overlay>().ok())
        .and_then(|v| v.window())
        .ok_or("Missing browser overlay")?;
    if slot.parent().as_ref() != Some(&parent) || slot == parent {
        return Err("Browser has no private overlay window".into());
    }
    let region = if overlays.is_empty() {
        None
    } else {
        let region = Region::create_rectangle(&RectangleInt::new(
            0,
            0,
            bounds.width.round() as i32,
            bounds.height.round() as i32,
        ));
        for r in overlays {
            region
                .subtract_rectangle(&RectangleInt::new(
                    r.x as i32,
                    r.y as i32,
                    r.width as i32,
                    r.height as i32,
                ))
                .map_err(|e| e.to_string())?;
        }
        Some(region)
    };
    slot.shape_combine_region(region.as_ref(), 0, 0);
    widget.input_shape_combine_region(region.as_ref());
    Ok(())
}
