//! COM `IDataObject` + `IDataObjectAsyncCapability` + `IEnumFORMATETC` for virtual file drag-out.
//!
//! Offers `CFSTR_FILEDESCRIPTORW` (without `FD_FILESIZE`, with `FD_PROGRESSUI`) and
//! `CFSTR_FILECONTENTS` (`TYMED_ISTREAM`), plus arbitrary stored formats set by Shell helpers
//! (`IDragSourceHelper`, `DragImageBits`, `Performed DropEffect`, etc.).

use std::mem::size_of;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use windows::Win32::Foundation::{
    BOOL, DATA_S_SAMEFORMATETC, DV_E_FORMATETC, DV_E_LINDEX, DV_E_TYMED, E_INVALIDARG, E_NOTIMPL,
    E_OUTOFMEMORY, E_POINTER, HGLOBAL, MAX_PATH, S_FALSE, S_OK,
};
use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
use windows::Win32::System::Com::{
    DATADIR_GET, DVASPECT_CONTENT, FORMATETC, IAdviseSink, IBindCtx, IDataObject,
    IDataObject_Impl, IEnumFORMATETC, IEnumFORMATETC_Impl, IEnumSTATDATA, IStream, STGMEDIUM,
    STGMEDIUM_0, TYMED_HGLOBAL, TYMED_ISTREAM,
};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GHND};
use windows::Win32::System::Ole::{OleDuplicateData, ReleaseStgMedium, CLIPBOARD_FORMAT};
use windows::Win32::UI::Shell::{
    IDataObjectAsyncCapability, IDataObjectAsyncCapability_Impl, FD_ATTRIBUTES, FD_PROGRESSUI,
    FD_UNICODE, FILEGROUPDESCRIPTORW,
};
use windows_core::{implement, w, Error, HRESULT, Result};

use crate::payload::SharedPayload;
use crate::stream::VirtualFileStream;

/// Cached registered clipboard format IDs.
pub struct ClipboardFormats {
    pub file_descriptor_w: u16,
    pub file_contents: u16,
}

impl ClipboardFormats {
    pub fn register() -> Self {
        let fd = unsafe { RegisterClipboardFormatW(w!("FileGroupDescriptorW")) } as u16;
        let fc = unsafe { RegisterClipboardFormatW(w!("FileContents")) } as u16;
        Self {
            file_descriptor_w: fd,
            file_contents: fc,
        }
    }
}

/// Callback invoked when Explorer calls `IDataObjectAsyncCapability::EndOperation`.
pub type EndOperationCallback = Box<dyn Fn(HRESULT, u32) + Send + Sync>;

struct StoredFormat {
    fmt: FORMATETC,
    medium: STGMEDIUM,
}

impl Drop for StoredFormat {
    fn drop(&mut self) {
        unsafe {
            ReleaseStgMedium(&mut self.medium);
        }
    }
}

// StoredFormat is only accessed through Mutex on the STA thread (or dropped on STA exit).
unsafe impl Send for StoredFormat {}

#[implement(IDataObject, IDataObjectAsyncCapability)]
pub struct VirtualFileDataObject {
    formats: ClipboardFormats,
    payload: Arc<SharedPayload>,
    stored: Mutex<Vec<StoredFormat>>,
    async_mode: AtomicBool,
    in_operation: Arc<AtomicBool>,
    end_op_cb: Mutex<Option<EndOperationCallback>>,
}

impl VirtualFileDataObject {
    pub fn new(
        payload: Arc<SharedPayload>,
        in_operation: Arc<AtomicBool>,
        end_op_cb: Option<EndOperationCallback>,
    ) -> Self {
        Self {
            formats: ClipboardFormats::register(),
            payload,
            stored: Mutex::new(Vec::new()),
            async_mode: AtomicBool::new(true),
            in_operation,
            end_op_cb: Mutex::new(end_op_cb),
        }
    }

    pub fn formats(&self) -> &ClipboardFormats {
        &self.formats
    }

    fn is_file_descriptor(&self, p: &FORMATETC) -> bool {
        p.cfFormat == self.formats.file_descriptor_w
            && (p.dwAspect & DVASPECT_CONTENT.0) != 0
            && (p.tymed & TYMED_HGLOBAL.0 as u32) != 0
            && p.lindex == -1
    }

    fn is_file_contents(&self, p: &FORMATETC) -> bool {
        p.cfFormat == self.formats.file_contents
            && (p.dwAspect & DVASPECT_CONTENT.0) != 0
            && (p.tymed & TYMED_ISTREAM.0 as u32) != 0
            && (p.lindex == 0 || p.lindex == -1)
    }

    fn build_file_descriptor_hglobal(&self) -> Result<HGLOBAL> {
        let size = size_of::<FILEGROUPDESCRIPTORW>();
        let hglobal = unsafe { GlobalAlloc(GHND, size)? };
        let ptr = unsafe { GlobalLock(hglobal) } as *mut FILEGROUPDESCRIPTORW;
        if ptr.is_null() {
            return Err(Error::from(E_OUTOFMEMORY));
        }

        let utf16: Vec<u16> = self.payload.file_name().encode_utf16().collect();
        let max_chars = (MAX_PATH as usize).saturating_sub(1);
        let len = utf16.len().min(max_chars);

        let mut fgd = FILEGROUPDESCRIPTORW::default();
        fgd.cItems = 1;
        // Intentionally omit FD_FILESIZE: the final PDF byte count is not known up front.
        // FD_PROGRESSUI tells Explorer to display its progress dialog while extracting.
        fgd.fgd[0].dwFlags = (FD_UNICODE.0 | FD_PROGRESSUI.0 | FD_ATTRIBUTES.0) as u32;
        fgd.fgd[0].dwFileAttributes = FILE_ATTRIBUTE_NORMAL.0;
        let mut name_buf = [0u16; MAX_PATH as usize];
        name_buf[..len].copy_from_slice(&utf16[..len]);
        fgd.fgd[0].cFileName = name_buf;

        unsafe {
            std::ptr::write_unaligned(ptr, fgd);
            let _ = GlobalUnlock(hglobal);
        }
        Ok(hglobal)
    }

    fn clone_medium(fmt: &FORMATETC, src: &STGMEDIUM) -> Result<STGMEDIUM> {
        let mut dst = STGMEDIUM {
            tymed: src.tymed,
            u: STGMEDIUM_0::default(),
            pUnkForRelease: std::mem::ManuallyDrop::new(None),
        };
        if src.tymed == TYMED_HGLOBAL.0 as u32 {
            let src_h = unsafe { src.u.hGlobal };
            let dup = unsafe {
                OleDuplicateData(
                    windows::Win32::Foundation::HANDLE(src_h.0),
                    CLIPBOARD_FORMAT(fmt.cfFormat),
                    windows::Win32::System::Memory::GMEM_MOVEABLE,
                )
            };
            if dup.is_invalid() {
                return Err(Error::from(E_OUTOFMEMORY));
            }
            dst.u.hGlobal = HGLOBAL(dup.0);
            Ok(dst)
        } else if src.tymed == TYMED_ISTREAM.0 as u32 {
            let stream_opt = unsafe { &*src.u.pstm };
            if let Some(s) = stream_opt {
                dst.u.pstm = std::mem::ManuallyDrop::new(Some(s.clone()));
            }
            Ok(dst)
        } else {
            // For GDI/bitmap/other handles set by IDragSourceHelper, duplicate via OleDuplicateData.
            let src_h = unsafe { src.u.hGlobal };
            let dup = unsafe {
                OleDuplicateData(
                    windows::Win32::Foundation::HANDLE(src_h.0),
                    CLIPBOARD_FORMAT(fmt.cfFormat),
                    windows::Win32::System::Memory::GLOBAL_ALLOC_FLAGS(0),
                )
            };
            if dup.is_invalid() {
                return Err(Error::from(DV_E_TYMED));
            }
            dst.u.hGlobal = HGLOBAL(dup.0);
            Ok(dst)
        }
    }
}

impl IDataObject_Impl for VirtualFileDataObject_Impl {
    fn GetData(&self, pformatetcin: *const FORMATETC) -> Result<STGMEDIUM> {
        if pformatetcin.is_null() {
            return Err(Error::from(E_POINTER));
        }
        let req = unsafe { &*pformatetcin };

        if req.cfFormat == self.formats.file_descriptor_w {
            if req.lindex != -1 {
                return Err(Error::from(DV_E_LINDEX));
            }
            if (req.tymed & TYMED_HGLOBAL.0 as u32) == 0 {
                return Err(Error::from(DV_E_TYMED));
            }
            let hglobal = self.build_file_descriptor_hglobal()?;
            return Ok(STGMEDIUM {
                tymed: TYMED_HGLOBAL.0 as u32,
                u: STGMEDIUM_0 { hGlobal: hglobal },
                pUnkForRelease: std::mem::ManuallyDrop::new(None),
            });
        }

        if req.cfFormat == self.formats.file_contents {
            if req.lindex != 0 && req.lindex != -1 {
                return Err(Error::from(DV_E_LINDEX));
            }
            if (req.tymed & TYMED_ISTREAM.0 as u32) == 0 {
                return Err(Error::from(DV_E_TYMED));
            }
            let stream: IStream = VirtualFileStream::new(Arc::clone(&self.payload)).into();
            return Ok(STGMEDIUM {
                tymed: TYMED_ISTREAM.0 as u32,
                u: STGMEDIUM_0 {
                    pstm: std::mem::ManuallyDrop::new(Some(stream)),
                },
                pUnkForRelease: std::mem::ManuallyDrop::new(None),
            });
        }

        let stored = self.stored.lock().unwrap_or_else(|e| e.into_inner());
        for entry in stored.iter() {
            if entry.fmt.cfFormat == req.cfFormat
                && entry.fmt.dwAspect == req.dwAspect
                && entry.fmt.lindex == req.lindex
                && (entry.fmt.tymed & req.tymed) != 0
            {
                return VirtualFileDataObject::clone_medium(&entry.fmt, &entry.medium);
            }
        }

        Err(Error::from(DV_E_FORMATETC))
    }

    fn GetDataHere(&self, _pformatetc: *const FORMATETC, _pmedium: *mut STGMEDIUM) -> Result<()> {
        Err(Error::from(E_NOTIMPL))
    }

    fn QueryGetData(&self, pformatetc: *const FORMATETC) -> HRESULT {
        if pformatetc.is_null() {
            return E_POINTER;
        }
        let req = unsafe { &*pformatetc };
        if self.is_file_descriptor(req) || self.is_file_contents(req) {
            return S_OK;
        }
        let stored = self.stored.lock().unwrap_or_else(|e| e.into_inner());
        for entry in stored.iter() {
            if entry.fmt.cfFormat == req.cfFormat
                && entry.fmt.dwAspect == req.dwAspect
                && entry.fmt.lindex == req.lindex
                && (entry.fmt.tymed & req.tymed) != 0
            {
                return S_OK;
            }
        }
        DV_E_FORMATETC
    }

    fn GetCanonicalFormatEtc(
        &self,
        _pformatectin: *const FORMATETC,
        pformatetcout: *mut FORMATETC,
    ) -> HRESULT {
        if !pformatetcout.is_null() {
            unsafe {
                (*pformatetcout).ptd = std::ptr::null_mut();
            }
        }
        DATA_S_SAMEFORMATETC
    }

    fn SetData(
        &self,
        pformatetc: *const FORMATETC,
        pmedium: *const STGMEDIUM,
        frelease: BOOL,
    ) -> Result<()> {
        if pformatetc.is_null() || pmedium.is_null() {
            return Err(Error::from(E_POINTER));
        }
        let fmt = unsafe { *pformatetc };
        let medium = if frelease.as_bool() {
            // Take ownership directly.
            unsafe { std::ptr::read(pmedium) }
        } else {
            // Duplicate since caller retains ownership.
            VirtualFileDataObject::clone_medium(&fmt, unsafe { &*pmedium })?
        };

        let mut stored = self.stored.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = stored.iter_mut().find(|e| {
            e.fmt.cfFormat == fmt.cfFormat
                && e.fmt.dwAspect == fmt.dwAspect
                && e.fmt.lindex == fmt.lindex
        }) {
            *existing = StoredFormat { fmt, medium };
        } else {
            stored.push(StoredFormat { fmt, medium });
        }
        Ok(())
    }

    fn EnumFormatEtc(&self, dwdirection: u32) -> Result<IEnumFORMATETC> {
        if dwdirection != DATADIR_GET.0 as u32 {
            return Err(Error::from(E_NOTIMPL));
        }
        let mut list = vec![
            FORMATETC {
                cfFormat: self.formats.file_descriptor_w,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            },
            FORMATETC {
                cfFormat: self.formats.file_contents,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: 0,
                tymed: TYMED_ISTREAM.0 as u32,
            },
        ];
        let stored = self.stored.lock().unwrap_or_else(|e| e.into_inner());
        for entry in stored.iter() {
            list.push(entry.fmt);
        }
        let enumerator: IEnumFORMATETC = FormatEtcEnum::new(list).into();
        Ok(enumerator)
    }

    fn DAdvise(
        &self,
        _pformatetc: *const FORMATETC,
        _advf: u32,
        _padvsink: Option<&IAdviseSink>,
    ) -> Result<u32> {
        Err(Error::from(windows::Win32::Foundation::OLE_E_ADVISENOTSUPPORTED))
    }

    fn DUnadvise(&self, _dwconnection: u32) -> Result<()> {
        Err(Error::from(windows::Win32::Foundation::OLE_E_ADVISENOTSUPPORTED))
    }

    fn EnumDAdvise(&self) -> Result<IEnumSTATDATA> {
        Err(Error::from(windows::Win32::Foundation::OLE_E_ADVISENOTSUPPORTED))
    }
}

impl IDataObjectAsyncCapability_Impl for VirtualFileDataObject_Impl {
    fn SetAsyncMode(&self, fdoopasync: BOOL) -> Result<()> {
        self.async_mode.store(fdoopasync.as_bool(), Ordering::Release);
        Ok(())
    }

    fn GetAsyncMode(&self) -> Result<BOOL> {
        Ok(BOOL::from(self.async_mode.load(Ordering::Acquire)))
    }

    fn StartOperation(&self, _pbcreserved: Option<&IBindCtx>) -> Result<()> {
        self.in_operation.store(true, Ordering::Release);
        Ok(())
    }

    fn InOperation(&self) -> Result<BOOL> {
        Ok(BOOL::from(self.in_operation.load(Ordering::Acquire)))
    }

    fn EndOperation(
        &self,
        hresult: HRESULT,
        _pbcreserved: Option<&IBindCtx>,
        dweffects: u32,
    ) -> Result<()> {
        self.in_operation.store(false, Ordering::Release);
        let guard = self.end_op_cb.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cb) = guard.as_ref() {
            cb(hresult, dweffects);
        }
        Ok(())
    }
}

#[implement(IEnumFORMATETC)]
struct FormatEtcEnum {
    items: Vec<FORMATETC>,
    index: AtomicU32,
}

impl FormatEtcEnum {
    fn new(items: Vec<FORMATETC>) -> Self {
        Self {
            items,
            index: AtomicU32::new(0),
        }
    }
}

impl IEnumFORMATETC_Impl for FormatEtcEnum_Impl {
    fn Next(
        &self,
        celt: u32,
        rgelt: *mut FORMATETC,
        pceltfetched: *mut u32,
    ) -> HRESULT {
        if rgelt.is_null() {
            return E_POINTER;
        }
        if celt > 1 && pceltfetched.is_null() {
            return E_INVALIDARG;
        }
        let mut fetched = 0u32;
        let mut cur = self.index.load(Ordering::Acquire) as usize;
        while fetched < celt && cur < self.items.len() {
            unsafe {
                *rgelt.add(fetched as usize) = self.items[cur];
            }
            fetched += 1;
            cur += 1;
        }
        self.index.store(cur as u32, Ordering::Release);
        if !pceltfetched.is_null() {
            unsafe {
                *pceltfetched = fetched;
            }
        }
        if fetched == celt {
            S_OK
        } else {
            S_FALSE
        }
    }

    fn Skip(&self, celt: u32) -> Result<()> {
        let cur = self.index.load(Ordering::Acquire) as usize;
        let next = cur.saturating_add(celt as usize);
        if next <= self.items.len() {
            self.index.store(next as u32, Ordering::Release);
            Ok(())
        } else {
            self.index.store(self.items.len() as u32, Ordering::Release);
            Err(Error::from(S_FALSE))
        }
    }

    fn Reset(&self) -> Result<()> {
        self.index.store(0, Ordering::Release);
        Ok(())
    }

    fn Clone(&self) -> Result<IEnumFORMATETC> {
        let clone = FormatEtcEnum {
            items: self.items.clone(),
            index: AtomicU32::new(self.index.load(Ordering::Acquire)),
        };
        Ok(clone.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::c_void;
    use std::thread;
    use std::time::Duration;
    use windows::Win32::System::Com::CoInitializeEx;
    use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;
    use windows_core::Interface;

    #[test]
    fn data_object_offers_unicode_descriptor_without_size_and_async_stream() {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let payload = Arc::new(SharedPayload::new("Übersicht — Plan 日本語.pdf".into()));
        let in_op = Arc::new(AtomicBool::new(false));
        let ended = Arc::new(AtomicBool::new(false));
        let ended2 = Arc::clone(&ended);

        let obj_impl = VirtualFileDataObject::new(
            Arc::clone(&payload),
            Arc::clone(&in_op),
            Some(Box::new(move |hr, _eff| {
                assert_eq!(hr, S_OK);
                ended2.store(true, Ordering::Release);
            })),
        );
        let formats = ClipboardFormats::register();
        let data_obj: IDataObject = obj_impl.into();

        // Check IDataObjectAsyncCapability
        let async_cap: IDataObjectAsyncCapability = data_obj.cast().unwrap();
        assert!(unsafe { async_cap.GetAsyncMode() }.unwrap().as_bool());
        assert!(!unsafe { async_cap.InOperation() }.unwrap().as_bool());
        unsafe { async_cap.StartOperation(None) }.unwrap();
        assert!(unsafe { async_cap.InOperation() }.unwrap().as_bool());

        // Check CFSTR_FILEDESCRIPTORW
        let fd_fmt = FORMATETC {
            cfFormat: formats.file_descriptor_w,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        assert_eq!(unsafe { data_obj.QueryGetData(&fd_fmt) }, S_OK);
        let mut med = unsafe { data_obj.GetData(&fd_fmt) }.unwrap();
        assert_eq!(med.tymed, TYMED_HGLOBAL.0 as u32);
        unsafe {
            let ptr = GlobalLock(med.u.hGlobal) as *const FILEGROUPDESCRIPTORW;
            assert!(!ptr.is_null());
            let fgd = std::ptr::read_unaligned(ptr);
            let c_items = fgd.cItems;
            assert_eq!(c_items, 1);
            let fd = fgd.fgd[0];
            let dw_flags = fd.dwFlags;
            // Must have FD_PROGRESSUI and FD_UNICODE, must NOT have FD_FILESIZE (0x0040)
            assert_ne!(dw_flags & FD_PROGRESSUI.0 as u32, 0);
            assert_ne!(dw_flags & FD_UNICODE.0 as u32, 0);
            assert_eq!(dw_flags & 0x0040, 0);
            let c_file_name = fd.cFileName;
            let end = c_file_name.iter().position(|&c| c == 0).unwrap();
            let decoded = String::from_utf16(&c_file_name[..end]).unwrap();
            assert_eq!(decoded, "Übersicht — Plan 日本語.pdf");
            let _ = GlobalUnlock(med.u.hGlobal);
            ReleaseStgMedium(&mut med);
        }

        // Check CFSTR_FILECONTENTS with delayed delivery
        let fc_fmt = FORMATETC {
            cfFormat: formats.file_contents,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: 0,
            tymed: TYMED_ISTREAM.0 as u32,
        };
        assert_eq!(unsafe { data_obj.QueryGetData(&fc_fmt) }, S_OK);
        let mut fc_med = unsafe { data_obj.GetData(&fc_fmt) }.unwrap();
        let stream: IStream = unsafe { (*fc_med.u.pstm).clone().unwrap() };
        unsafe { ReleaseStgMedium(&mut fc_med) };

        let p2 = Arc::clone(&payload);
        let producer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            p2.finish(b"%PDF-1.7\nasync body".to_vec());
        });

        let mut buf = [0u8; 64];
        let mut read = 0u32;
        let hr = unsafe { stream.Read(buf.as_mut_ptr() as *mut c_void, 64, Some(&mut read)) };
        assert_eq!(hr, S_FALSE);
        assert_eq!(&buf[..read as usize], b"%PDF-1.7\nasync body");
        producer.join().unwrap();

        unsafe { async_cap.EndOperation(S_OK, None, 1) }.unwrap();
        assert!(!unsafe { async_cap.InOperation() }.unwrap().as_bool());
        assert!(ended.load(Ordering::Acquire));
    }

    #[test]
    fn set_data_round_trips_custom_formats() {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let payload = Arc::new(SharedPayload::new("a.pdf".into()));
        let in_op = Arc::new(AtomicBool::new(false));
        let data_obj: IDataObject = VirtualFileDataObject::new(payload, in_op, None).into();

        let custom_cf = unsafe { RegisterClipboardFormatW(w!("RedcolumnTestFormat")) } as u16;
        let fmt = FORMATETC {
            cfFormat: custom_cf,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        let hglobal = unsafe { GlobalAlloc(GHND, 4) }.unwrap();
        unsafe {
            let p = GlobalLock(hglobal) as *mut u32;
            *p = 0xDEADBEEF;
            let _ = GlobalUnlock(hglobal);
        }
        let med = STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: hglobal },
            pUnkForRelease: std::mem::ManuallyDrop::new(None),
        };
        unsafe { data_obj.SetData(&fmt, &med, BOOL(1)) }.unwrap();
        assert_eq!(unsafe { data_obj.QueryGetData(&fmt) }, S_OK);
        let mut got = unsafe { data_obj.GetData(&fmt) }.unwrap();
        unsafe {
            let p = GlobalLock(got.u.hGlobal) as *const u32;
            assert_eq!(*p, 0xDEADBEEF);
            let _ = GlobalUnlock(got.u.hGlobal);
            ReleaseStgMedium(&mut got);
        }
    }
}
