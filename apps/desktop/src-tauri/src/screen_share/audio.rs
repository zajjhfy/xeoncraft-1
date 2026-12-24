use super::Source;
use livekit::webrtc::{
    audio_source::native::NativeAudioSource,
    prelude::{AudioFrame, AudioSourceOptions},
};
use std::{mem::ManuallyDrop, ptr::null_mut, sync::mpsc as blocking, time::Duration};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE},
        Media::Audio::*,
        System::{
            Com::{
                BLOB, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize, StructuredStorage::*,
            },
            Threading::{CreateEventW, WaitForSingleObject},
            Variant::VT_BLOB,
        },
    },
    core::{HRESULT, IUnknown, Interface, PCWSTR, Ref, implement},
};

const RATE: u32 = 48_000;
const CHANNELS: u32 = 2;
const FRAME_SAMPLES: usize = (RATE / 100 * CHANNELS) as usize;

pub(super) struct Capture {
    pub output: NativeAudioSource,
    worker: JoinHandle<()>,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[derive(Clone, Copy)]
pub(super) struct Target {
    pid: u32,
    mode: PROCESS_LOOPBACK_MODE,
}

impl Target {
    pub fn from_source(source: Source) -> Option<Self> {
        let own_process = std::process::id();
        let (pid, mode) = match source {
            Source::Window { pid, .. } => {
                if pid == own_process {
                    return None;
                }
                (pid, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE)
            }
            Source::Monitor(_) => (
                own_process,
                PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
            ),
        };
        Some(Self { pid, mode })
    }
}

impl Capture {
    pub async fn start(target: Target) -> Option<Self> {
        let (tx, mut samples) = mpsc::channel(8);
        let (ready, is_ready) = oneshot::channel();
        std::thread::Builder::new()
            .name("screen-share-audio".into())
            .spawn(move || {
                let _ = record(target.pid, target.mode, tx, ready);
            })
            .ok()?;
        tokio::time::timeout(Duration::from_secs(2), is_ready)
            .await
            .ok()?
            .ok()?;
        let output = NativeAudioSource::new(AudioSourceOptions::default(), RATE, CHANNELS, 40);
        let source = output.clone();
        let worker = tokio::spawn(async move {
            while let Some(data) = samples.recv().await {
                let frame = AudioFrame {
                    data: data.as_slice().into(),
                    sample_rate: RATE,
                    num_channels: CHANNELS,
                    samples_per_channel: RATE / 100,
                };
                if source.capture_frame(&frame).await.is_err() {
                    break;
                }
            }
        });
        Some(Self { output, worker })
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
    pid: u32,
    mode: PROCESS_LOOPBACK_MODE,
    samples: mpsc::Sender<[i16; FRAME_SAMPLES]>,
    ready: oneshot::Sender<()>,
) -> windows::core::Result<()> {
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let _apartment = Apartment;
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
        if ready.send(()).is_ok() {
            let _ = packets(&capture, &event, &samples);
        }
        client.Stop()
    }
}

fn packets(
    capture: &IAudioCaptureClient,
    event: &Event,
    output: &mpsc::Sender<[i16; FRAME_SAMPLES]>,
) -> windows::core::Result<()> {
    let mut batch = [0; FRAME_SAMPLES];
    let mut index = 0;
    unsafe {
        while !output.is_closed() {
            WaitForSingleObject(event.0, 100);
            while capture.GetNextPacketSize()? > 0 {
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
