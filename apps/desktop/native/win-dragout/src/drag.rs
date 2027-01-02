//! Dedicated STA thread runner for Windows OLE virtual-file drag-and-drop.
//!
//! Runs `OleInitialize`, `AttachThreadInput`, `IDragSourceHelper`, `DoDragDrop`, and the post-drop
//! STA message pump for `IDataObjectAsyncCapability` completely off Electron's main thread.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    BOOL, COLORREF, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, LPARAM, POINT, SIZE, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
    HDC,
};
use windows::Win32::System::Com::{CoCreateInstance, IDataObject, CLSCTX_INPROC_SERVER};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, OleInitialize, OleUninitialize, DROPEFFECT_COPY,
    DROPEFFECT_NONE,
};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Shell::{
    CLSID_DragDropHelper, IDragSourceHelper, IDragSourceHelper2, DSH_ALLOWDROPDESCRIPTIONTEXT,
    SHDRAGIMAGE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, MsgWaitForMultipleObjects, PeekMessageW, PostThreadMessageW,
    TranslateMessage, MSG, PM_REMOVE, QS_ALLINPUT, WM_APP, WM_MOUSEMOVE, WM_QUIT,
};
use windows_core::{Interface, HRESULT};

use crate::data_object::VirtualFileDataObject;
use crate::drop_source::VirtualDropSource;
use crate::payload::SharedPayload;

const WM_APP_END_OP: u32 = WM_APP + 1;
const WM_APP_CANCEL: u32 = WM_APP + 2;

/// Maximum time to keep pumping STA messages after the payload has finished/failed if an external
/// drop target never calls `EndOperation`.
const POST_PAYLOAD_END_OP_TIMEOUT: Duration = Duration::from_secs(30);

/// Optional 32bpp BGRA drag image (matching Electron's `NativeImage.toBitmap()`).
pub struct DragIcon {
    pub width: i32,
    pub height: i32,
    pub offset_x: i32,
    pub offset_y: i32,
    pub bgra: Vec<u8>,
}

/// Lifecycle events emitted from the STA thread back to JavaScript.
#[derive(Debug, Clone)]
pub enum DragEvent {
    /// `DoDragDrop` returned (mouse released or Escape pressed).
    DragEnded {
        result: &'static str,
        async_started: bool,
        dropped_on_self: bool,
        effect: u32,
    },
    /// Explorer called `IDataObjectAsyncCapability::EndOperation`.
    EndOperation {
        hresult: i32,
        effect: u32,
    },
    /// The STA thread has exited and all COM resources are released.
    Finished,
}

/// Handle to an active virtual drag session.
pub struct DragSession {
    payload: Arc<SharedPayload>,
    sta_tid: Arc<AtomicU32>,
    cancelled: Arc<AtomicBool>,
    active: Arc<AtomicBool>,
}

impl DragSession {
    pub fn file_name(&self) -> &str {
        self.payload.file_name()
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    /// Supply the extracted PDF bytes.
    pub fn finish(&self, data: Vec<u8>) -> bool {
        self.payload.finish(data)
    }

    /// Signal extraction failure or cancellation so any waiting `IStream` aborts cleanly.
    pub fn fail(&self) -> bool {
        self.payload.fail()
    }

    /// Cancel an active drag or post-drop wait and wake the STA thread.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.payload.fail();
        let tid = self.sta_tid.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                // Wake DoDragDrop's modal loop (QueryContinueDrag) as well as our post-drop loop.
                let _ = PostThreadMessageW(tid, WM_MOUSEMOVE, WPARAM(0), LPARAM(0));
                let _ = PostThreadMessageW(tid, WM_APP_CANCEL, WPARAM(0), LPARAM(0));
            }
        }
    }
}

fn create_bgra_bitmap(icon: &DragIcon) -> Option<HBITMAP> {
    if icon.width <= 0 || icon.height <= 0 {
        return None;
    }
    let expected = (icon.width as usize).checked_mul(icon.height as usize)?.checked_mul(4)?;
    if icon.bgra.len() < expected {
        return None;
    }

    let mut bmi = BITMAPINFO::default();
    bmi.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: icon.width,
        // Negative height = top-down DIB matching Electron's NativeImage.toBitmap().
        biHeight: -icon.height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
    };

    let mut bits: *mut c_void = std::ptr::null_mut();
    let hbmp = unsafe {
        CreateDIBSection(HDC::default(), &bmi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?
    };
    if bits.is_null() {
        unsafe {
            let _ = DeleteObject(hbmp);
        }
        return None;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(icon.bgra.as_ptr(), bits as *mut u8, expected);
    }
    Some(hbmp)
}

fn attach_drag_image(data_object: &IDataObject, icon: &DragIcon) {
    let Some(hbmp) = create_bgra_bitmap(icon) else {
        return;
    };
    let helper: Result<IDragSourceHelper, _> =
        unsafe { CoCreateInstance(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER) };
    let Ok(helper) = helper else {
        unsafe {
            let _ = DeleteObject(hbmp);
        }
        return;
    };
    if let Ok(helper2) = helper.cast::<IDragSourceHelper2>() {
        unsafe {
            let _ = helper2.SetFlags(DSH_ALLOWDROPDESCRIPTIONTEXT.0 as u32);
        }
    }
    let shdi = SHDRAGIMAGE {
        sizeDragImage: SIZE {
            cx: icon.width,
            cy: icon.height,
        },
        ptOffset: POINT {
            x: icon.offset_x.clamp(0, icon.width.saturating_sub(1)),
            y: icon.offset_y.clamp(0, icon.height.saturating_sub(1)),
        },
        hbmpDragImage: hbmp,
        crColorKey: COLORREF(0xFFFF_FFFF),
    };
    let res = unsafe { helper.InitializeFromBitmap(&shdi, data_object) };
    if res.is_err() {
        // On success, IDragSourceHelper owns hbmp; on failure, we must free it.
        unsafe {
            let _ = DeleteObject(hbmp);
        }
    }
}

/// Start a virtual-file OLE drag on a dedicated STA thread and return immediately.
pub fn start_virtual_drag(
    file_name: String,
    ui_tid: u32,
    icon: Option<DragIcon>,
    on_event: Arc<dyn Fn(DragEvent) + Send + Sync>,
) -> std::io::Result<Arc<DragSession>> {
    let payload = Arc::new(SharedPayload::new(file_name));
    let sta_tid = Arc::new(AtomicU32::new(0));
    let cancelled = Arc::new(AtomicBool::new(false));
    let active = Arc::new(AtomicBool::new(true));

    let session = Arc::new(DragSession {
        payload: Arc::clone(&payload),
        sta_tid: Arc::clone(&sta_tid),
        cancelled: Arc::clone(&cancelled),
        active: Arc::clone(&active),
    });

    let payload_t = Arc::clone(&payload);
    let sta_tid_t = Arc::clone(&sta_tid);
    let cancelled_t = Arc::clone(&cancelled);
    let active_t = Arc::clone(&active);

    thread::Builder::new()
        .name("win-dragout-sta".into())
        .spawn(move || {
            let ole_ok = unsafe { OleInitialize(None) }.is_ok();
            if !ole_ok {
                payload_t.fail();
                active_t.store(false, Ordering::Release);
                on_event(DragEvent::DragEnded {
                    result: "error",
                    async_started: false,
                    dropped_on_self: false,
                    effect: 0,
                });
                on_event(DragEvent::Finished);
                return;
            }

            let tid = unsafe { GetCurrentThreadId() };
            sta_tid_t.store(tid, Ordering::Release);

            // Attach to Electron's UI thread input queue so DoDragDrop sees mouse capture and
            // button state cleanly. VirtualDropSource detaches as soon as the drag finishes.
            let attached = Arc::new(AtomicBool::new(false));
            if ui_tid != 0 && ui_tid != tid {
                let ok = unsafe { AttachThreadInput(tid, ui_tid, BOOL(1)) }.as_bool();
                if ok {
                    attached.store(true, Ordering::Release);
                }
            }

            let in_operation = Arc::new(AtomicBool::new(false));
            let on_event_end = Arc::clone(&on_event);
            let end_cb = Box::new(move |hr: HRESULT, eff: u32| {
                on_event_end(DragEvent::EndOperation {
                    hresult: hr.0,
                    effect: eff,
                });
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_APP_END_OP, WPARAM(0), LPARAM(0));
                }
            });

            {
                let data_object: IDataObject = VirtualFileDataObject::new(
                    Arc::clone(&payload_t),
                    Arc::clone(&in_operation),
                    Some(end_cb),
                )
                .into();

                if let Some(ref ic) = icon {
                    attach_drag_image(&data_object, ic);
                }

                let dropped_on_self = Arc::new(AtomicBool::new(false));
                let drop_source: IDropSource = VirtualDropSource::new(
                    tid,
                    ui_tid,
                    Arc::clone(&attached),
                    Arc::clone(&cancelled_t),
                    Arc::clone(&dropped_on_self),
                )
                .into();

                let mut effect = DROPEFFECT_NONE;
                let hr = unsafe { DoDragDrop(&data_object, &drop_source, DROPEFFECT_COPY, &mut effect) };

                // Safeguard: always detach input queues once DoDragDrop returns.
                if attached.swap(false, Ordering::AcqRel) {
                    unsafe {
                        let _ = AttachThreadInput(tid, ui_tid, BOOL(0));
                    }
                }

                let async_started = in_operation.load(Ordering::Acquire);
                let self_drop = dropped_on_self.load(Ordering::Acquire);
                let result = if hr == DRAGDROP_S_DROP {
                    if effect != DROPEFFECT_NONE || async_started {
                        "dropped"
                    } else {
                        "cancelled"
                    }
                } else if hr == DRAGDROP_S_CANCEL {
                    "cancelled"
                } else {
                    "error"
                };

                on_event(DragEvent::DragEnded {
                    result,
                    async_started,
                    dropped_on_self: self_drop,
                    effect: effect.0,
                });

                if async_started {
                    // Pump COM/Windows messages on this dedicated STA thread until Explorer calls
                    // EndOperation, the session is cancelled, or the post-payload safety timeout
                    // expires.
                    let mut payload_done_at: Option<Instant> = None;
                    let mut msg = MSG::default();
                    loop {
                        if !in_operation.load(Ordering::Acquire) || cancelled_t.load(Ordering::Acquire) {
                            break;
                        }
                        if !payload_t.is_pending() {
                            let done_at = *payload_done_at.get_or_insert_with(Instant::now);
                            if done_at.elapsed() >= POST_PAYLOAD_END_OP_TIMEOUT {
                                break;
                            }
                        }
                        let mut quit = false;
                        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
                            if msg.message == WM_QUIT
                                || msg.message == WM_APP_END_OP
                                || msg.message == WM_APP_CANCEL
                            {
                                quit = true;
                                break;
                            }
                            unsafe {
                                let _ = TranslateMessage(&msg);
                                DispatchMessageW(&msg);
                            }
                        }
                        if quit
                            || !in_operation.load(Ordering::Acquire)
                            || cancelled_t.load(Ordering::Acquire)
                        {
                            break;
                        }
                        unsafe {
                            let _ = MsgWaitForMultipleObjects(None, false, 250, QS_ALLINPUT);
                        }
                    }
                } else if result != "dropped" {
                    payload_t.fail();
                }

                // COM objects (data_object, drop_source) drop here before OleUninitialize.
            }

            unsafe {
                OleUninitialize();
            }
            active_t.store(false, Ordering::Release);
            on_event(DragEvent::Finished);
        })?;

    Ok(session)
}
