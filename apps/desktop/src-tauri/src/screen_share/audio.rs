use super::Source;
use livekit::webrtc::{
    audio_source::native::NativeAudioSource,
    prelude::{AudioFrame, AudioSourceOptions},
};
use std::{
    mem::ManuallyDrop,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null_mut,
    sync::{Arc, mpsc as blocking},
    time::Duration,
};
use tauri::Webview;
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};
use windows::{
    Win32::{
        Foundation::{
            CloseHandle, E_NOINTERFACE, E_NOTIMPL, ERROR_NOT_FOUND, HANDLE, WAIT_TIMEOUT,
        },
        Media::Audio::*,
        System::{
            Com::{
                BLOB, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize, StructuredStorage::*,
            },
            Threading::{CreateEventW, OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
            Variant::VT_BLOB,
        },
    },
    core::{HRESULT, IUnknown, Interface, PCWSTR, Ref, implement},
};
use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;

const RATE: u32 = 48_000;
const CHANNELS: u32 = 2;
const FRAME_SAMPLES: usize = (RATE / 100 * CHANNELS) as usize;
// Microsoft documents build 20348, but OBS uses process loopback from Windows 10 2004.
// Activation still determines whether the API is available on the running system.
const MIN_PROCESS_LOOPBACK_BUILD: u32 = 19_041;

#[link(name = "ntdll")]
unsafe extern "system" {
    // GetVersionExW reports a compatibility-manifested version (9200 on Win10/11
    // without a supportedOS manifest). RtlGetVersion returns the real OS build.
    fn RtlGetVersion(version_information: *mut OSVERSIONINFOW) -> i32;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum AudioError {
    Unsupported,
    DeviceInvalidated,
    Failed,
}

fn os_build_number() -> Option<u32> {
    let mut info = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    let status = unsafe { RtlGetVersion(&raw mut info) };
    (status == 0 && info.dwBuildNumber > 0).then_some(info.dwBuildNumber)
}

fn classify_activate_error(code: HRESULT, os_build: Option<u32>) -> AudioError {
    if os_build.is_some_and(|build| build < MIN_PROCESS_LOOPBACK_BUILD) {
        return AudioError::Unsupported;
    }
    if code == E_NOTIMPL || code == E_NOINTERFACE || code == HRESULT::from_win32(ERROR_NOT_FOUND.0)
    {
        return AudioError::Unsupported;
    }
    classify_runtime_error(code)
}

fn classify_runtime_error(code: HRESULT) -> AudioError {
    if code == AUDCLNT_E_DEVICE_INVALIDATED || code == AUDCLNT_E_SERVICE_NOT_RUNNING {
        AudioError::DeviceInvalidated
    } else {
        AudioError::Failed
    }
}

pub(super) fn new_source() -> NativeAudioSource {
    NativeAudioSource::new(AudioSourceOptions::default(), RATE, CHANNELS, 40)
}

pub(super) struct Capture {
    worker: JoinHandle<()>,
    stopped: oneshot::Receiver<AudioError>,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[derive(Clone)]
pub(super) struct Target {
    pid: u32,
    mode: PROCESS_LOOPBACK_MODE,
    excluded_process: Option<Arc<OwnedHandle>>,
}

impl Target {
    pub async fn from_source(source: Source, webview: &Webview) -> Option<Self> {
        match source {
            Source::Window { pid, .. } => (pid != std::process::id()).then_some(Self {
                pid,
                mode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                excluded_process: None,
            }),
            Source::Monitor(_) => {
                let (send, receive) = oneshot::channel();
                webview
                    .with_webview(move |platform| {
                        let target = (|| unsafe {
                            let core = platform.controller().CoreWebView2().ok()?;
                            let mut pid = 0;
                            core.BrowserProcessId(&mut pid).ok()?;
                            Self::exclude_process(pid)
                        })();
                        let _ = send.send(target);
                    })
                    .ok()?;
                tokio::time::timeout(Duration::from_secs(2), receive)
                    .await
                    .ok()?
                    .ok()?
            }
        }
    }

    fn exclude_process(pid: u32) -> Option<Self> {
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.ok()?;
        // Keep the process object alive so a replacement browser cannot reuse this PID.
        let process = unsafe { OwnedHandle::from_raw_handle(process.0) };
        Some(Self {
            pid,
            mode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
            excluded_process: Some(Arc::new(process)),
        })
    }

    fn filter_valid(&self) -> bool {
        self.excluded_process.as_ref().is_none_or(|process| unsafe {
            WaitForSingleObject(HANDLE(process.as_raw_handle()), 0) == WAIT_TIMEOUT
        })
    }
}

impl Capture {
    pub async fn start(target: Target, source: NativeAudioSource) -> Result<Self, AudioError> {
        if os_build_number().is_some_and(|build| build < MIN_PROCESS_LOOPBACK_BUILD) {
            return Err(AudioError::Unsupported);
        }
        let (tx, mut samples) = mpsc::channel(8);
        let (ready, is_ready) = oneshot::channel();
        let (ended_tx, ended_rx) = oneshot::channel();
        std::thread::Builder::new()
            .name("screen-share-audio".into())
            .spawn(move || {
                record(target, tx, ready, ended_tx);
            })
            .map_err(|_| AudioError::Failed)?;
        match tokio::time::timeout(Duration::from_secs(2), is_ready).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(error))) => return Err(error),
            _ => return Err(AudioError::Failed),
        }
        let (stopped_tx, stopped) = oneshot::channel();
        let worker = tokio::spawn(async move {
            let mut source_failed = false;
            while let Some(data) = samples.recv().await {
                let frame = AudioFrame {
                    data: data.as_slice().into(),
                    sample_rate: RATE,
                    num_channels: CHANNELS,
                    samples_per_channel: RATE / 100,
                };
                if source.capture_frame(&frame).await.is_err() {
                    source_failed = true;
                    break;
                }
            }
            drop(samples);
            let reason = if source_failed {
                AudioError::Failed
            } else {
                ended_rx.await.unwrap_or(AudioError::Failed)
            };
            let _ = stopped_tx.send(reason);
        });
        Ok(Self { worker, stopped })
    }

    pub async fn wait_stopped(&mut self) -> AudioError {
        (&mut self.stopped).await.unwrap_or(AudioError::Failed)
    }
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct Event(HANDLE);

impl Drop for Event {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activation(blocking::SyncSender<()>);

impl IActivateAudioInterfaceCompletionHandler_Impl for Activation_Impl {
    fn ActivateCompleted(
        &self,
        _: Ref<'_, IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let _ = self.0.try_send(());
        Ok(())
    }
}

fn activate(pid: u32, mode: PROCESS_LOOPBACK_MODE) -> windows::core::Result<IAudioClient> {
    let (done, completion) = blocking::sync_channel(1);
    let handler: IActivateAudioInterfaceCompletionHandler = Activation(done).into();
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: mode,
            },
        },
    };
    let args = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as _,
                        pBlobData: (&raw mut params).cast(),
                    },
                },
            }),
        },
    });
    unsafe {
        let operation = ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*args),
            &handler,
        )?;
        completion
            .recv()
            .map_err(|_| windows::core::Error::from_hresult(HRESULT(0x80004005u32 as i32)))?;
        let mut status = HRESULT(0);
        let mut client: Option<IUnknown> = None;
        operation.GetActivateResult(&mut status, &mut client)?;
        status.ok()?;
        client
            .ok_or_else(|| windows::core::Error::from_hresult(HRESULT(0x80004003u32 as i32)))?
            .cast()
    }
}

fn record(
    target: Target,
    samples: mpsc::Sender<[i16; FRAME_SAMPLES]>,
    ready: oneshot::Sender<Result<(), AudioError>>,
    ended: oneshot::Sender<AudioError>,
) {
    if !target.filter_valid() {
        let _ = ready.send(Err(AudioError::Failed));
        return;
    }
    let build = os_build_number();
    let started = unsafe { start_client(target.pid, target.mode) };
    let (_apartment, event, client, capture) = match started {
        Ok(session) => session,
        Err(error) => {
            let _ = ready.send(Err(classify_activate_error(error.code(), build)));
            return;
        }
    };
    if ready.send(Ok(())).is_err() {
        unsafe {
            let _ = client.Stop();
        }
        return;
    }
    let packet_result = packets(&capture, &event, &target, &samples);
    unsafe {
        let _ = client.Stop();
    }
    if !samples.is_closed() {
        let reason = match packet_result {
            Err(error) => classify_runtime_error(error.code()),
            Ok(()) => AudioError::Failed,
        };
        let _ = ended.send(reason);
    }
}

unsafe fn start_client(
    pid: u32,
    mode: PROCESS_LOOPBACK_MODE,
) -> windows::core::Result<(Apartment, Event, IAudioClient, IAudioCaptureClient)> {
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let apartment = Apartment;
        let event = Event(CreateEventW(None, false, false, PCWSTR::null())?);
        let client = activate(pid, mode)?;
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as _,
            nChannels: CHANNELS as _,
            nSamplesPerSec: RATE,
            nAvgBytesPerSec: RATE * CHANNELS * 2,
            nBlockAlign: (CHANNELS * 2) as _,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK
                | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            0,
            0,
            &format,
            None,
        )?;
        client.SetEventHandle(event.0)?;
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        Ok((apartment, event, client, capture))
    }
}

fn packets(
    capture: &IAudioCaptureClient,
    event: &Event,
    target: &Target,
    output: &mpsc::Sender<[i16; FRAME_SAMPLES]>,
) -> windows::core::Result<()> {
    let mut batch = [0; FRAME_SAMPLES];
    let mut index = 0;
    unsafe {
        while !output.is_closed() && target.filter_valid() {
            WaitForSingleObject(event.0, 100);
            while target.filter_valid() && capture.GetNextPacketSize()? > 0 {
                let (mut data, mut frames, mut flags) = (null_mut(), 0, 0);
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                let count = frames as usize * CHANNELS as usize;
                let silent = data.is_null() || flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
                for sample in 0..count {
                    batch[index] = if silent {
                        0
                    } else {
                        data.cast::<i16>().add(sample).read_unaligned()
                    };
                    index += 1;
                    if index == batch.len() {
                        // Keep audio latency bounded if the publisher is temporarily slower than capture.
                        let _ = output.try_send(batch);
                        index = 0;
                    }
                }
                capture.ReleaseBuffer(frames)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::windows::process::CommandExt, process::Command};
    use windows::Win32::System::Threading::CREATE_NO_WINDOW;

    #[test]
    fn monitor_audio_rejects_an_exited_excluded_process() {
        let mut process = Command::new("cmd.exe")
            .args(["/D", "/C", "exit", "0"])
            .creation_flags(CREATE_NO_WINDOW.0)
            .spawn()
            .unwrap();
        let target = Target::exclude_process(process.id()).unwrap();
        assert_eq!(target.pid, process.id());
        assert_eq!(
            target.mode,
            PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
        );
        assert!(process.wait().unwrap().success());
        assert!(!target.filter_valid());
    }

    #[test]
    fn classifies_activate_errors_by_build_and_hresult() {
        let generic_failure = HRESULT(0x80004005u32 as i32);
        assert_eq!(
            classify_activate_error(generic_failure, Some(19_040)),
            AudioError::Unsupported
        );
        for build in [19_041, 19_045, 22_631] {
            assert_eq!(
                classify_activate_error(generic_failure, Some(build)),
                AudioError::Failed
            );
        }
        assert_eq!(
            classify_activate_error(E_NOTIMPL, Some(19_045)),
            AudioError::Unsupported
        );
        assert_eq!(
            classify_activate_error(E_NOINTERFACE, Some(22_631)),
            AudioError::Unsupported
        );
        assert_eq!(
            classify_activate_error(HRESULT::from_win32(ERROR_NOT_FOUND.0), Some(22_631)),
            AudioError::Unsupported
        );
        assert_eq!(
            classify_activate_error(AUDCLNT_E_DEVICE_INVALIDATED, Some(22_631)),
            AudioError::DeviceInvalidated
        );
        assert_eq!(
            classify_activate_error(AUDCLNT_E_SERVICE_NOT_RUNNING, Some(22_631)),
            AudioError::DeviceInvalidated
        );
        assert_eq!(
            classify_activate_error(generic_failure, None),
            AudioError::Failed
        );
    }

    #[test]
    fn classifies_runtime_errors() {
        assert_eq!(
            classify_runtime_error(AUDCLNT_E_DEVICE_INVALIDATED),
            AudioError::DeviceInvalidated
        );
        assert_eq!(
            classify_runtime_error(AUDCLNT_E_SERVICE_NOT_RUNNING),
            AudioError::DeviceInvalidated
        );
        assert_eq!(
            classify_runtime_error(AUDCLNT_E_UNSUPPORTED_FORMAT),
            AudioError::Failed
        );
        assert_eq!(
            classify_runtime_error(HRESULT(0x80004005u32 as i32)),
            AudioError::Failed
        );
    }
}
