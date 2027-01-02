//! COM `IStream` implementation backed by `SharedPayload`.
//!
//! Blocks in `Read`, `Stat`, and `Seek(END)` until JavaScript supplies the finished PDF bytes or
//! marks the drag as failed/cancelled. Because this object lives on a dedicated STA thread,
//! blocking here never blocks Electron's main thread or renderer.

use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use windows::Win32::Foundation::{E_ABORT, E_INVALIDARG, E_NOTIMPL, E_POINTER, S_FALSE, S_OK};
use windows::Win32::System::Com::{
    ISequentialStream_Impl, IStream, IStream_Impl, STATSTG, STREAM_SEEK, STREAM_SEEK_CUR,
    STREAM_SEEK_END, STREAM_SEEK_SET, STGTY_STREAM,
};
use windows_core::{implement, Error, HRESULT, Result};

use crate::payload::SharedPayload;

#[implement(IStream)]
pub struct VirtualFileStream {
    payload: Arc<SharedPayload>,
    pos: AtomicU64,
}

impl VirtualFileStream {
    pub fn new(payload: Arc<SharedPayload>) -> Self {
        Self {
            payload,
            pos: AtomicU64::new(0),
        }
    }

    fn with_pos(payload: Arc<SharedPayload>, pos: u64) -> Self {
        Self {
            payload,
            pos: AtomicU64::new(pos),
        }
    }
}

impl ISequentialStream_Impl for VirtualFileStream_Impl {
    fn Read(&self, pv: *mut c_void, cb: u32, pcbread: *mut u32) -> HRESULT {
        if pv.is_null() && cb > 0 {
            return E_POINTER;
        }
        let result: Result<(u32, bool)> = self.payload.wait_and_read(|opt| {
            let Some(bytes) = opt else {
                return Err(Error::from(E_ABORT));
            };
            let cur = self.pos.load(Ordering::Acquire) as usize;
            if cur >= bytes.len() || cb == 0 {
                return Ok((0, cb > 0));
            }
            let avail = bytes.len() - cur;
            let to_copy = avail.min(cb as usize);
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr().add(cur), pv as *mut u8, to_copy);
            }
            self.pos.store((cur + to_copy) as u64, Ordering::Release);
            Ok((to_copy as u32, (to_copy as u32) < cb))
        });

        match result {
            Ok((copied, short)) => {
                if !pcbread.is_null() {
                    unsafe {
                        *pcbread = copied;
                    }
                }
                if short {
                    S_FALSE
                } else {
                    S_OK
                }
            }
            Err(e) => {
                if !pcbread.is_null() {
                    unsafe {
                        *pcbread = 0;
                    }
                }
                e.code()
            }
        }
    }

    fn Write(&self, _pv: *const c_void, _cb: u32, _pcbwritten: *mut u32) -> HRESULT {
        E_NOTIMPL
    }
}

impl IStream_Impl for VirtualFileStream_Impl {
    fn Seek(&self, dlibmove: i64, dworigin: STREAM_SEEK, plibnewposition: *mut u64) -> Result<()> {
        let base: i128 = match dworigin {
            STREAM_SEEK_SET => 0,
            STREAM_SEEK_CUR => self.pos.load(Ordering::Acquire) as i128,
            STREAM_SEEK_END => {
                let len = self.payload.wait_and_read(|opt| {
                    opt.map(|b| b.len() as i128).ok_or_else(|| Error::from(E_ABORT))
                })?;
                len
            }
            _ => return Err(Error::from(E_INVALIDARG)),
        };
        let next = base + dlibmove as i128;
        if next < 0 {
            return Err(Error::from(E_INVALIDARG));
        }
        let next_u64 = next as u64;
        self.pos.store(next_u64, Ordering::Release);
        if !plibnewposition.is_null() {
            unsafe {
                *plibnewposition = next_u64;
            }
        }
        Ok(())
    }

    fn SetSize(&self, _libnewsize: u64) -> Result<()> {
        Err(Error::from(E_NOTIMPL))
    }

    fn CopyTo(
        &self,
        pstm: Option<&IStream>,
        cb: u64,
        pcbread: *mut u64,
        pcbwritten: *mut u64,
    ) -> Result<()> {
        let Some(dst) = pstm else {
            return Err(Error::from(E_POINTER));
        };
        let data = self.payload.wait_and_read(|opt| {
            let Some(bytes) = opt else {
                return Err(Error::from(E_ABORT));
            };
            let cur = self.pos.load(Ordering::Acquire) as usize;
            if cur >= bytes.len() || cb == 0 {
                return Ok(Vec::new());
            }
            let avail = (bytes.len() - cur) as u64;
            let n = avail.min(cb) as usize;
            self.pos.store((cur + n) as u64, Ordering::Release);
            Ok(bytes[cur..cur + n].to_vec())
        })?;

        let mut total_written: u64 = 0;
        const CHUNK: usize = 64 * 1024;
        for chunk in data.chunks(CHUNK) {
            let mut written: u32 = 0;
            let hr = unsafe {
                dst.Write(
                    chunk.as_ptr() as *const c_void,
                    chunk.len() as u32,
                    Some(&mut written),
                )
            };
            if hr.is_err() {
                if !pcbread.is_null() {
                    unsafe { *pcbread = data.len() as u64 };
                }
                if !pcbwritten.is_null() {
                    unsafe { *pcbwritten = total_written };
                }
                return Err(Error::from(hr));
            }
            total_written += written as u64;
        }
        if !pcbread.is_null() {
            unsafe { *pcbread = data.len() as u64 };
        }
        if !pcbwritten.is_null() {
            unsafe { *pcbwritten = total_written };
        }
        Ok(())
    }

    fn Commit(&self, _grfcommitflags: &windows::Win32::System::Com::STGC) -> Result<()> {
        Ok(())
    }

    fn Revert(&self) -> Result<()> {
        Err(Error::from(E_NOTIMPL))
    }

    fn LockRegion(
        &self,
        _liboffset: u64,
        _cb: u64,
        _dwlocktype: &windows::Win32::System::Com::LOCKTYPE,
    ) -> Result<()> {
        Err(Error::from(E_NOTIMPL))
    }

    fn UnlockRegion(&self, _liboffset: u64, _cb: u64, _dwlocktype: u32) -> Result<()> {
        Err(Error::from(E_NOTIMPL))
    }

    fn Stat(&self, pstatstg: *mut STATSTG, _grfstatflag: &windows::Win32::System::Com::STATFLAG) -> Result<()> {
        if pstatstg.is_null() {
            return Err(Error::from(E_POINTER));
        }
        let size = self.payload.wait_and_read(|opt| {
            opt.map(|b| b.len() as u64).ok_or_else(|| Error::from(E_ABORT))
        })?;
        unsafe {
            let mut stg = STATSTG::default();
            stg.r#type = STGTY_STREAM.0 as u32;
            stg.cbSize = size;
            *pstatstg = stg;
        }
        Ok(())
    }

    fn Clone(&self) -> Result<IStream> {
        let cloned = VirtualFileStream::with_pos(
            Arc::clone(&self.payload),
            self.pos.load(Ordering::Acquire),
        );
        Ok(cloned.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;
    use windows::Win32::System::Com::STATFLAG_NONAME;

    #[test]
    fn stream_reads_chunks_seeks_and_stats() {
        let payload = Arc::new(SharedPayload::new("test.pdf".into()));
        let stream: IStream = VirtualFileStream::new(Arc::clone(&payload)).into();

        let p2 = Arc::clone(&payload);
        let producer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(25));
            p2.finish(b"%PDF-1.7\n0123456789".to_vec());
        });

        let mut stat = STATSTG::default();
        unsafe { stream.Stat(&mut stat, STATFLAG_NONAME) }.unwrap();
        assert_eq!(stat.cbSize, 19);

        let mut buf = [0u8; 9];
        let mut read = 0u32;
        let hr = unsafe { stream.Read(buf.as_mut_ptr() as *mut c_void, 9, Some(&mut read)) };
        assert_eq!(hr, S_OK);
        assert_eq!(read, 9);
        assert_eq!(&buf, b"%PDF-1.7\n");

        let mut rest = [0u8; 32];
        let hr2 = unsafe { stream.Read(rest.as_mut_ptr() as *mut c_void, 32, Some(&mut read)) };
        assert_eq!(hr2, S_FALSE);
        assert_eq!(read, 10);
        assert_eq!(&rest[..10], b"0123456789");

        // EOF
        let hr3 = unsafe { stream.Read(rest.as_mut_ptr() as *mut c_void, 32, Some(&mut read)) };
        assert_eq!(hr3, S_FALSE);
        assert_eq!(read, 0);

        // Seek back to start
        let mut pos = 99u64;
        unsafe { stream.Seek(0, STREAM_SEEK_SET, Some(&mut pos)) }.unwrap();
        assert_eq!(pos, 0);
        let hr4 = unsafe { stream.Read(buf.as_mut_ptr() as *mut c_void, 5, Some(&mut read)) };
        assert_eq!(hr4, S_OK);
        assert_eq!(&buf[..5], b"%PDF-");

        producer.join().unwrap();
    }

    #[test]
    fn stream_aborts_cleanly_on_failure() {
        let payload = Arc::new(SharedPayload::new("fail.pdf".into()));
        let stream: IStream = VirtualFileStream::new(Arc::clone(&payload)).into();

        let p2 = Arc::clone(&payload);
        let producer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            p2.fail();
        });

        let mut buf = [0u8; 16];
        let mut read = 99u32;
        let hr = unsafe { stream.Read(buf.as_mut_ptr() as *mut c_void, 16, Some(&mut read)) };
        assert_eq!(hr, E_ABORT);
        assert_eq!(read, 0);

        let mut stat = STATSTG::default();
        let err = unsafe { stream.Stat(&mut stat, STATFLAG_NONAME) }.unwrap_err();
        assert_eq!(err.code(), E_ABORT);

        producer.join().unwrap();
    }
}
