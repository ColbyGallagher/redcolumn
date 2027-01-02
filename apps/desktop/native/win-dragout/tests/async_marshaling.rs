//! Cross-apartment COM marshaling tests simulating Windows Explorer's async drop extraction.
//!
//! Run with `DRAGOUT_SPIKE_DELAY_MS=11000 cargo test --test async_marshaling -- --nocapture`
//! to exercise the 10+ second delayed extraction spike.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{E_ABORT, LPARAM, S_FALSE, S_OK, WPARAM};
use windows::Win32::System::Com::Marshal::CoMarshalInterThreadInterfaceInStream;
use windows::Win32::System::Com::StructuredStorage::CoGetInterfaceAndReleaseStream;
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, DVASPECT_CONTENT, FORMATETC, IDataObject, IStream,
    COINIT_APARTMENTTHREADED, TYMED_HGLOBAL, TYMED_ISTREAM,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock};
use windows::Win32::System::Ole::{OleInitialize, OleUninitialize, ReleaseStgMedium};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Shell::{IDataObjectAsyncCapability, FILEGROUPDESCRIPTORW};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, MsgWaitForMultipleObjects, PeekMessageW, PostThreadMessageW,
    TranslateMessage, MSG, PM_REMOVE, QS_ALLINPUT, WM_APP, WM_QUIT,
};
use windows_core::{Interface, HRESULT};

use win_dragout::data_object::{ClipboardFormats, VirtualFileDataObject};
use win_dragout::payload::SharedPayload;

const WM_APP_END_OP: u32 = WM_APP + 1;

/// Raw pointer wrapper to move a COM `IStream` marshal stream across threads (valid per MSDN
/// `CoMarshalInterThreadInterfaceInStream`).
struct SendStreamPtr(*mut c_void);
unsafe impl Send for SendStreamPtr {}

fn run_marshaled_async_drop(
    file_name: &str,
    delay: Duration,
    deliver: Option<Vec<u8>>,
) -> (String, Result<Vec<u8>, HRESULT>, u64) {
    let payload = Arc::new(SharedPayload::new(file_name.to_string()));
    let payload_sta = Arc::clone(&payload);
    let (tx_stream, rx_stream) = mpsc::channel::<SendStreamPtr>();

    // Thread A: Dedicated STA thread (owns VirtualFileDataObject and pumps COM messages).
    let sta_thread = thread::spawn(move || {
        unsafe { OleInitialize(None) }.unwrap();
        let tid = unsafe { GetCurrentThreadId() };
        let in_op = Arc::new(AtomicBool::new(true));

        let end_cb = Box::new(move |_hr: HRESULT, _eff: u32| {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_APP_END_OP, WPARAM(0), LPARAM(0));
            }
        });

        {
            let data_obj: IDataObject =
                VirtualFileDataObject::new(payload_sta, Arc::clone(&in_op), Some(end_cb)).into();
            let marshal_stream =
                unsafe { CoMarshalInterThreadInterfaceInStream(&IDataObject::IID, &data_obj) }
                    .unwrap();
            tx_stream
                .send(SendStreamPtr(marshal_stream.into_raw()))
                .unwrap();

            let mut msg = MSG::default();
            while in_op.load(Ordering::Acquire) {
                let mut quit = false;
                while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
                    if msg.message == WM_QUIT || msg.message == WM_APP_END_OP {
                        quit = true;
                        break;
                    }
                    unsafe {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
                if quit || !in_op.load(Ordering::Acquire) {
                    break;
                }
                unsafe {
                    let _ = MsgWaitForMultipleObjects(None, false, 100, QS_ALLINPUT);
                }
            }
        }
        unsafe { OleUninitialize() };
    });

    let stream_ptr = rx_stream.recv().unwrap();

    // Thread B: Simulates explorer.exe's background async copy thread in a separate STA.
    let explorer_thread = thread::spawn(move || {
        let stream_ptr = stream_ptr;
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.unwrap();
        // CoGetInterfaceAndReleaseStream takes ownership and releases marshal_stream itself.
        let marshal_stream =
            std::mem::ManuallyDrop::new(unsafe { IStream::from_raw(stream_ptr.0) });
        let data_obj: IDataObject =
            unsafe { CoGetInterfaceAndReleaseStream(&*marshal_stream) }.unwrap();
        let async_cap: IDataObjectAsyncCapability = data_obj.cast().unwrap();
        assert!(unsafe { async_cap.GetAsyncMode() }.unwrap().as_bool());
        unsafe { async_cap.StartOperation(None) }.unwrap();

        let formats = ClipboardFormats::register();
        // 1. Read CFSTR_FILEDESCRIPTORW
        let fd_fmt = FORMATETC {
            cfFormat: formats.file_descriptor_w,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        let mut fd_med = unsafe { data_obj.GetData(&fd_fmt) }.unwrap();
        let decoded_name = unsafe {
            let ptr = GlobalLock(fd_med.u.hGlobal) as *const FILEGROUPDESCRIPTORW;
            let fgd = std::ptr::read_unaligned(ptr);
            let name_arr = fgd.fgd[0].cFileName;
            let end = name_arr.iter().position(|&c| c == 0).unwrap();
            let s = String::from_utf16(&name_arr[..end]).unwrap();
            let _ = GlobalUnlock(fd_med.u.hGlobal);
            ReleaseStgMedium(&mut fd_med);
            s
        };

        // 2. Read CFSTR_FILECONTENTS (IStream::Read marshals back to Thread A's STA)
        let fc_fmt = FORMATETC {
            cfFormat: formats.file_contents,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: 0,
            tymed: TYMED_ISTREAM.0 as u32,
        };
        let mut fc_med = unsafe { data_obj.GetData(&fc_fmt) }.unwrap();
        let stream: IStream = unsafe { (*fc_med.u.pstm).clone().unwrap() };
        unsafe { ReleaseStgMedium(&mut fc_med) };

        let mut out = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        let mut final_hr = S_OK;
        loop {
            let mut n = 0u32;
            let hr = unsafe {
                stream.Read(
                    chunk.as_mut_ptr() as *mut c_void,
                    chunk.len() as u32,
                    Some(&mut n),
                )
            };
            if hr.is_err() {
                final_hr = hr;
                break;
            }
            out.extend_from_slice(&chunk[..n as usize]);
            if hr == S_FALSE || n == 0 {
                break;
            }
        }

        let result = if final_hr.is_ok() {
            Ok(out)
        } else {
            Err(final_hr)
        };
        let eff = if result.is_ok() { 1 } else { 0 };
        unsafe { async_cap.EndOperation(final_hr, None, eff) }.unwrap();
        drop(stream);
        drop(async_cap);
        drop(data_obj);
        unsafe { CoUninitialize() };
        (decoded_name, result)
    });

    // Thread C (current thread = simulates Electron main thread):
    // Tick every 25ms for `delay` and verify we NEVER block!
    let start = Instant::now();
    let mut max_gap_ms = 0u64;
    let mut last = Instant::now();
    while start.elapsed() < delay {
        thread::sleep(Duration::from_millis(25));
        let gap = last.elapsed().as_millis() as u64;
        if gap > max_gap_ms {
            max_gap_ms = gap;
        }
        last = Instant::now();
    }

    match deliver {
        Some(bytes) => assert!(payload.finish(bytes)),
        None => assert!(payload.fail()),
    }

    let (name, res) = explorer_thread.join().unwrap();
    sta_thread.join().unwrap();
    (name, res, max_gap_ms)
}

#[test]
fn cross_apartment_async_drop_delivers_delayed_bytes_without_blocking_main() {
    let delay_ms: u64 = std::env::var("DRAGOUT_SPIKE_DELAY_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(150);
    let expected = b"%PDF-1.7\nDelayed async virtual file content".to_vec();
    let (name, res, max_gap_ms) = run_marshaled_async_drop(
        "Übersicht — Plan 日本語.pdf",
        Duration::from_millis(delay_ms),
        Some(expected.clone()),
    );
    eprintln!("cross_apartment_async_drop: delay={delay_ms}ms, max_main_gap={max_gap_ms}ms");
    assert_eq!(name, "Übersicht — Plan 日本語.pdf");
    assert_eq!(res.unwrap(), expected);
    // Main thread stayed completely responsive throughout the delay.
    assert!(max_gap_ms < 250, "main thread stalled for {max_gap_ms}ms");
}

#[test]
fn cross_apartment_async_drop_aborts_cleanly_on_failure() {
    let (name, res, _) =
        run_marshaled_async_drop("broken.pdf", Duration::from_millis(50), None);
    assert_eq!(name, "broken.pdf");
    assert_eq!(res.unwrap_err(), E_ABORT);
}

#[test]
fn cross_apartment_async_drop_streams_large_file() {
    // 8 MiB payload with valid PDF header.
    let mut big = vec![b'A'; 8 * 1024 * 1024];
    big[..9].copy_from_slice(b"%PDF-1.7\n");
    let (_, res, _) =
        run_marshaled_async_drop("large.pdf", Duration::from_millis(30), Some(big.clone()));
    let got = res.unwrap();
    assert_eq!(got.len(), big.len());
    assert_eq!(got, big);
}

#[test]
fn concurrent_async_drops_do_not_interfere() {
    let t1 = thread::spawn(|| {
        run_marshaled_async_drop(
            "first.pdf",
            Duration::from_millis(120),
            Some(b"%PDF-1.7\nfirst".to_vec()),
        )
    });
    let t2 = thread::spawn(|| {
        run_marshaled_async_drop(
            "second.pdf",
            Duration::from_millis(40),
            Some(b"%PDF-1.7\nsecond".to_vec()),
        )
    });
    let (n1, r1, _) = t1.join().unwrap();
    let (n2, r2, _) = t2.join().unwrap();
    assert_eq!(n1, "first.pdf");
    assert_eq!(r1.unwrap(), b"%PDF-1.7\nfirst");
    assert_eq!(n2, "second.pdf");
    assert_eq!(r2.unwrap(), b"%PDF-1.7\nsecond");
}
