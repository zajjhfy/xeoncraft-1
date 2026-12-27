use super::CAPTURE_ERROR;
use livekit::webrtc::{native::yuv_helper::argb_to_i420, prelude::I420Buffer};
use std::{
    ffi::{CStr, c_void},
    mem::{ManuallyDrop, align_of, size_of},
};
use windows::{
    Win32::{
        Foundation::{E_NOINTERFACE, RECT},
        Graphics::{
            Direct3D::Fxc::D3DCompile,
            Direct3D::{D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST, ID3DBlob},
            Direct3D11::*,
            Dxgi::Common::{
                DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT,
                DXGI_RATIONAL, DXGI_SAMPLE_DESC,
            },
        },
    },
    core::{Interface, PCSTR},
};
use windows_capture::frame::Frame;
use windows_sys::Win32::{
    Devices::Display::{
        DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
        DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
        DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO,
        DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SDR_WHITE_LEVEL,
        DISPLAYCONFIG_SOURCE_DEVICE_NAME, DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes,
        QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
    },
    Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, HWND},
    Graphics::Gdi::{
        GetMonitorInfoW, HMONITOR, MONITOR_DEFAULTTONEAREST, MONITORINFOEXW, MonitorFromWindow,
    },
};

pub(super) const MAX_WIDTH: u32 = 1920;
pub(super) const MAX_HEIGHT: u32 = 1080;
pub(super) const MIN_DIMENSION: u32 = 4;

const ADVANCED_COLOR_ENABLED_BIT: u32 = 1 << 1;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct DisplayColorInfo {
    pub hdr_enabled: bool,
    pub sdr_white_scale: f32,
}

impl Default for DisplayColorInfo {
    fn default() -> Self {
        Self {
            hdr_enabled: false,
            sdr_white_scale: 1.0,
        }
    }
}

fn parse_display_color_info(
    advanced_color_value: u32,
    sdr_white_level: Option<u32>,
) -> DisplayColorInfo {
    let hdr_enabled = (advanced_color_value & ADVANCED_COLOR_ENABLED_BIT) != 0;
    if !hdr_enabled {
        return DisplayColorInfo::default();
    }
    let scale = sdr_white_level
        .filter(|&level| level > 0)
        .map(|level| (level as f32 / 1000.0).clamp(1.0, 20.0))
        .unwrap_or(1.0);
    DisplayColorInfo {
        hdr_enabled: true,
        sdr_white_scale: scale,
    }
}

fn wide_str_slice(buf: &[u16]) -> &[u16] {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    &buf[..end]
}

pub(super) fn display_color_info_for_window(hwnd: usize) -> DisplayColorInfo {
    let monitor = unsafe { MonitorFromWindow(hwnd as HWND, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_null() {
        return DisplayColorInfo::default();
    }
    display_color_info_for_monitor(monitor as usize)
}

pub(super) fn display_color_info_for_monitor(monitor: usize) -> DisplayColorInfo {
    let hmonitor = monitor as HMONITOR;
    if hmonitor.is_null() {
        return DisplayColorInfo::default();
    }
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if unsafe { GetMonitorInfoW(hmonitor, &raw mut info.monitorInfo) } == 0 {
        return DisplayColorInfo::default();
    }
    let target_name = wide_str_slice(&info.szDevice);
    if target_name.is_empty() {
        return DisplayColorInfo::default();
    }

    let mut paths = Vec::new();
    let mut modes = Vec::new();
    for _ in 0..3 {
        let mut path_count = 0u32;
        let mut mode_count = 0u32;
        let status = unsafe {
            GetDisplayConfigBufferSizes(
                QDC_ONLY_ACTIVE_PATHS,
                &raw mut path_count,
                &raw mut mode_count,
            )
        };
        if status != ERROR_SUCCESS || path_count == 0 {
            return DisplayColorInfo::default();
        }
        paths.resize(path_count as usize, unsafe {
            std::mem::zeroed::<DISPLAYCONFIG_PATH_INFO>()
        });
        modes.resize(mode_count as usize, unsafe {
            std::mem::zeroed::<DISPLAYCONFIG_MODE_INFO>()
        });
        let status = unsafe {
            QueryDisplayConfig(
                QDC_ONLY_ACTIVE_PATHS,
                &raw mut path_count,
                paths.as_mut_ptr(),
                &raw mut mode_count,
                modes.as_mut_ptr(),
                std::ptr::null_mut(),
            )
        };
        if status == ERROR_SUCCESS {
            paths.truncate(path_count as usize);
            break;
        }
        if status != ERROR_INSUFFICIENT_BUFFER {
            return DisplayColorInfo::default();
        }
    }

    for path in &paths {
        let mut source_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                adapterId: path.sourceInfo.adapterId,
                id: path.sourceInfo.id,
            },
            ..Default::default()
        };
        if unsafe { DisplayConfigGetDeviceInfo(&raw mut source_name.header) }
            != ERROR_SUCCESS as i32
        {
            continue;
        }
        if wide_str_slice(&source_name.viewGdiDeviceName) != target_name {
            continue;
        }
        let mut adv = DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                size: size_of::<DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO>() as u32,
                adapterId: path.targetInfo.adapterId,
                id: path.targetInfo.id,
            },
            ..Default::default()
        };
        if unsafe { DisplayConfigGetDeviceInfo(&raw mut adv.header) } != ERROR_SUCCESS as i32 {
            return DisplayColorInfo::default();
        }
        let adv_value = unsafe { adv.Anonymous.value };
        let mut sdr = DISPLAYCONFIG_SDR_WHITE_LEVEL {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
                size: size_of::<DISPLAYCONFIG_SDR_WHITE_LEVEL>() as u32,
                adapterId: path.targetInfo.adapterId,
                id: path.targetInfo.id,
            },
            ..Default::default()
        };
        let sdr_level =
            if unsafe { DisplayConfigGetDeviceInfo(&raw mut sdr.header) } == ERROR_SUCCESS as i32 {
                Some(sdr.SDRWhiteLevel)
            } else {
                None
            };
        return parse_display_color_info(adv_value, sdr_level);
    }
    DisplayColorInfo::default()
}

#[repr(C)]
#[derive(Clone, Copy)]
struct BlitParams {
    inv_sdr_white: f32,
    is_hdr: u32,
    _pad: [u32; 2],
}

const BLIT_SHADER: &str = r#"
cbuffer BlitParams : register(b0) {
    float inv_sdr_white;
    uint is_hdr;
    uint2 _pad;
};

struct VsOut {
    float4 pos : SV_Position;
    float2 uv  : TEXCOORD0;
};

VsOut vs_main(uint id : SV_VertexID) {
    VsOut o;
    float2 uv = float2((id << 1) & 2, id & 2);
    o.uv = uv;
    o.pos = float4(uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
    return o;
}

Texture2D<float4> src_tex : register(t0);
SamplerState linear_clamp : register(s0);

float3 linear_to_srgb(float3 c) {
    float3 lo = 12.92 * c;
    float3 hi = 1.055 * pow(max(c, 0.0031308), 1.0 / 2.4) - 0.055;
    return lerp(lo, hi, step(0.0031308, c));
}

float4 ps_main(VsOut i) : SV_Target {
    float4 px = src_tex.Sample(linear_clamp, i.uv);
    if (is_hdr != 0) {
        float3 lin = max(px.rgb * inv_sdr_white, 0.0);
        float peak = max(lin.r, max(lin.g, lin.b));
        if (peak > 1.0) {
            lin /= peak;
        }
        return float4(linear_to_srgb(lin), 1.0);
    }
    return float4(px.rgb, 1.0);
}
"#;

/// Computes the target I420 dimensions inside 1920x1080 while preserving aspect ratio
/// and aligning both sides to multiples of 4 (matching libwebrtc's AdaptedVideoTrackSource(4)).
/// Frames smaller than 4 px on either axis are discarded so alignment never yields 0.
pub(super) fn target_dimensions(width: u32, height: u32) -> Option<(u32, u32)> {
    if width < MIN_DIMENSION || height < MIN_DIMENSION {
        return None;
    }
    if width <= MAX_WIDTH && height <= MAX_HEIGHT {
        return Some((width & !3, height & !3));
    }
    let scale =
        (f64::from(MAX_WIDTH) / f64::from(width)).min(f64::from(MAX_HEIGHT) / f64::from(height));
    let align4 = |value: f64, max: u32| -> u32 {
        (((value / 4.0).round() as u32) * 4).clamp(MIN_DIMENSION, max)
    };
    Some((
        align4(f64::from(width) * scale, MAX_WIDTH),
        align4(f64::from(height) * scale, MAX_HEIGHT),
    ))
}

/// Safely bridges a COM interface pointer from `windows-capture` (`windows 0.61.x`)
/// to `windows 0.62.x`. Both versions define COM interfaces as `#[repr(transparent)]`
/// wrappers around a single non-null `IUnknown` pointer.
unsafe fn bridge_com<Src, Dst: Interface>(src: &Src) -> Result<Dst, &'static str> {
    assert_eq!(size_of::<Src>(), size_of::<*mut c_void>());
    assert_eq!(align_of::<Src>(), align_of::<*mut c_void>());
    let raw_ptr = unsafe { std::ptr::read((src as *const Src).cast::<*mut c_void>()) };
    if raw_ptr.is_null() {
        return Err(CAPTURE_ERROR);
    }
    let borrowed = unsafe { Dst::from_raw_borrowed(&raw_ptr) }.ok_or(CAPTURE_ERROR)?;
    Ok(borrowed.clone())
}

fn check_device_healthy(device: &ID3D11Device) -> Result<(), &'static str> {
    if unsafe { device.GetDeviceRemovedReason() }.is_ok() {
        Ok(())
    } else {
        Err(CAPTURE_ERROR)
    }
}

fn create_texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    usage: D3D11_USAGE,
    bind_flags: u32,
    cpu_access_flags: u32,
) -> Result<ID3D11Texture2D, &'static str> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: usage,
        BindFlags: bind_flags,
        CPUAccessFlags: cpu_access_flags,
        MiscFlags: 0,
    };
    let mut texture = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }
        .map_err(|_| CAPTURE_ERROR)?;
    texture.ok_or(CAPTURE_ERROR)
}

struct StagingBuffer {
    width: u32,
    height: u32,
    texture: ID3D11Texture2D,
}

struct MappedTexture<'a> {
    context: &'a ID3D11DeviceContext,
    texture: &'a ID3D11Texture2D,
}

impl Drop for MappedTexture<'_> {
    fn drop(&mut self) {
        unsafe { self.context.Unmap(self.texture, 0) };
    }
}

struct VideoStreamGuard(D3D11_VIDEO_PROCESSOR_STREAM);

impl Drop for VideoStreamGuard {
    fn drop(&mut self) {
        unsafe {
            ManuallyDrop::drop(&mut self.0.pInputSurface);
        }
    }
}

#[derive(Clone, Copy)]
struct ScaleRequest {
    src_width: u32,
    src_height: u32,
    dst_width: u32,
    dst_height: u32,
}

struct VpCache {
    src_width: u32,
    src_height: u32,
    dst_width: u32,
    dst_height: u32,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    output: ID3D11Texture2D,
    output_view: ID3D11VideoProcessorOutputView,
    src_copy: Option<ID3D11Texture2D>,
}

struct VideoProcessorScaler {
    video_device: ID3D11VideoDevice,
    video_context: ID3D11VideoContext,
    cache: Option<VpCache>,
}

impl VideoProcessorScaler {
    fn try_new(device: &ID3D11Device, context: &ID3D11DeviceContext) -> Option<Self> {
        let video_device: ID3D11VideoDevice = device.cast().ok()?;
        let video_context: ID3D11VideoContext = context.cast().ok()?;
        Some(Self {
            video_device,
            video_context,
            cache: None,
        })
    }

    fn ensure_cache(
        &mut self,
        device: &ID3D11Device,
        src_width: u32,
        src_height: u32,
        dst_width: u32,
        dst_height: u32,
    ) -> Result<&mut VpCache, &'static str> {
        let valid = self.cache.as_ref().is_some_and(|cache| {
            cache.src_width == src_width
                && cache.src_height == src_height
                && cache.dst_width == dst_width
                && cache.dst_height == dst_height
        });
        if !valid {
            let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputFrameRate: DXGI_RATIONAL {
                    Numerator: 60,
                    Denominator: 1,
                },
                InputWidth: src_width,
                InputHeight: src_height,
                OutputFrameRate: DXGI_RATIONAL {
                    Numerator: 60,
                    Denominator: 1,
                },
                OutputWidth: dst_width,
                OutputHeight: dst_height,
                Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
            };
            let enumerator = unsafe {
                self.video_device
                    .CreateVideoProcessorEnumerator(&content_desc)
            }
            .map_err(|_| CAPTURE_ERROR)?;
            let processor = unsafe { self.video_device.CreateVideoProcessor(&enumerator, 0) }
                .map_err(|_| CAPTURE_ERROR)?;
            let output = create_texture(
                device,
                dst_width,
                dst_height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                D3D11_USAGE_DEFAULT,
                D3D11_BIND_RENDER_TARGET.0 as u32,
                0,
            )?;
            let out_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                },
            };
            let mut output_view = None;
            unsafe {
                self.video_device.CreateVideoProcessorOutputView(
                    &output,
                    &enumerator,
                    &out_desc,
                    Some(&mut output_view),
                )
            }
            .map_err(|_| CAPTURE_ERROR)?;
            let output_view = output_view.ok_or(CAPTURE_ERROR)?;

            let src_rect = RECT {
                left: 0,
                top: 0,
                right: src_width as i32,
                bottom: src_height as i32,
            };
            let dst_rect = RECT {
                left: 0,
                top: 0,
                right: dst_width as i32,
                bottom: dst_height as i32,
            };
            let color_space = D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0 };
            unsafe {
                self.video_context.VideoProcessorSetStreamFrameFormat(
                    &processor,
                    0,
                    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                );
                self.video_context
                    .VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
                self.video_context
                    .VideoProcessorSetStreamColorSpace(&processor, 0, &color_space);
                self.video_context
                    .VideoProcessorSetOutputColorSpace(&processor, &color_space);
                self.video_context.VideoProcessorSetStreamSourceRect(
                    &processor,
                    0,
                    true,
                    Some(&src_rect),
                );
                self.video_context.VideoProcessorSetStreamDestRect(
                    &processor,
                    0,
                    true,
                    Some(&dst_rect),
                );
                self.video_context.VideoProcessorSetOutputTargetRect(
                    &processor,
                    true,
                    Some(&dst_rect),
                );
            }
            self.cache = Some(VpCache {
                src_width,
                src_height,
                dst_width,
                dst_height,
                enumerator,
                processor,
                output,
                output_view,
                src_copy: None,
            });
        }
        Ok(self
            .cache
            .as_mut()
            .expect("video processor cache populated"))
    }

    fn scale(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        src: &ID3D11Texture2D,
        req: ScaleRequest,
    ) -> Result<ID3D11Texture2D, &'static str> {
        self.ensure_cache(
            device,
            req.src_width,
            req.src_height,
            req.dst_width,
            req.dst_height,
        )?;
        let video_device = &self.video_device;
        let video_context = &self.video_context;
        let cache = self
            .cache
            .as_mut()
            .expect("video processor cache populated");
        let in_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            FourCC: 0,
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPIV {
                    MipSlice: 0,
                    ArraySlice: 0,
                },
            },
        };
        let mut input_view = None;
        let created = unsafe {
            video_device.CreateVideoProcessorInputView(
                src,
                &cache.enumerator,
                &in_desc,
                Some(&mut input_view),
            )
        };
        let input_view = match (created, input_view) {
            (Ok(()), Some(view)) => view,
            _ => {
                check_device_healthy(device)?;
                if cache.src_copy.is_none() {
                    cache.src_copy = Some(create_texture(
                        device,
                        req.src_width,
                        req.src_height,
                        DXGI_FORMAT_B8G8R8A8_UNORM,
                        D3D11_USAGE_DEFAULT,
                        (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                        0,
                    )?);
                }
                let src_copy = cache.src_copy.as_ref().expect("source copy texture");
                unsafe { context.CopyResource(src_copy, src) };
                let mut retry_view = None;
                unsafe {
                    video_device.CreateVideoProcessorInputView(
                        src_copy,
                        &cache.enumerator,
                        &in_desc,
                        Some(&mut retry_view),
                    )
                }
                .map_err(|_| CAPTURE_ERROR)?;
                retry_view.ok_or(CAPTURE_ERROR)?
            }
        };
        let stream = VideoStreamGuard(D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            pInputSurface: ManuallyDrop::new(Some(input_view)),
            ..Default::default()
        });
        unsafe {
            video_context.VideoProcessorBlt(
                &cache.processor,
                &cache.output_view,
                0,
                std::slice::from_ref(&stream.0),
            )
        }
        .map_err(|_| CAPTURE_ERROR)?;
        Ok(cache.output.clone())
    }
}

struct BlitTarget {
    width: u32,
    height: u32,
    output: ID3D11Texture2D,
    rtv: ID3D11RenderTargetView,
}

struct BlitSourceCopy {
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    texture: ID3D11Texture2D,
    srv: ID3D11ShaderResourceView,
}

struct ShaderBlitScaler {
    vs: ID3D11VertexShader,
    ps: ID3D11PixelShader,
    sampler: ID3D11SamplerState,
    rasterizer: ID3D11RasterizerState,
    params: ID3D11Buffer,
    target: Option<BlitTarget>,
    src_copy: Option<BlitSourceCopy>,
}

fn compile_shader(entry: &CStr, target: &CStr) -> Result<ID3DBlob, &'static str> {
    let mut code = None;
    let mut errors = None;
    unsafe {
        D3DCompile(
            BLIT_SHADER.as_ptr().cast(),
            BLIT_SHADER.len(),
            PCSTR::null(),
            None,
            None,
            PCSTR(entry.as_ptr().cast()),
            PCSTR(target.as_ptr().cast()),
            0,
            0,
            &mut code,
            Some(&mut errors),
        )
    }
    .map_err(|_| CAPTURE_ERROR)?;
    code.ok_or(CAPTURE_ERROR)
}

impl ShaderBlitScaler {
    fn new(device: &ID3D11Device) -> Result<Self, &'static str> {
        let vs_blob = compile_shader(c"vs_main", c"vs_4_0")?;
        let ps_blob = compile_shader(c"ps_main", c"ps_4_0")?;
        let vs_bytes = unsafe {
            std::slice::from_raw_parts(
                vs_blob.GetBufferPointer().cast::<u8>(),
                vs_blob.GetBufferSize(),
            )
        };
        let ps_bytes = unsafe {
            std::slice::from_raw_parts(
                ps_blob.GetBufferPointer().cast::<u8>(),
                ps_blob.GetBufferSize(),
            )
        };
        let mut vs = None;
        unsafe { device.CreateVertexShader(vs_bytes, None, Some(&mut vs)) }
            .map_err(|_| CAPTURE_ERROR)?;
        let mut ps = None;
        unsafe { device.CreatePixelShader(ps_bytes, None, Some(&mut ps)) }
            .map_err(|_| CAPTURE_ERROR)?;
        let sampler_desc = D3D11_SAMPLER_DESC {
            Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
            AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
            ComparisonFunc: D3D11_COMPARISON_NEVER,
            MaxLOD: f32::MAX,
            ..Default::default()
        };
        let mut sampler = None;
        unsafe { device.CreateSamplerState(&sampler_desc, Some(&mut sampler)) }
            .map_err(|_| CAPTURE_ERROR)?;
        let rs_desc = D3D11_RASTERIZER_DESC {
            FillMode: D3D11_FILL_SOLID,
            CullMode: D3D11_CULL_NONE,
            DepthClipEnable: true.into(),
            ..Default::default()
        };
        let mut rasterizer = None;
        unsafe { device.CreateRasterizerState(&rs_desc, Some(&mut rasterizer)) }
            .map_err(|_| CAPTURE_ERROR)?;
        let params_desc = D3D11_BUFFER_DESC {
            ByteWidth: size_of::<BlitParams>() as u32,
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
            StructureByteStride: 0,
        };
        let mut params = None;
        unsafe { device.CreateBuffer(&params_desc, None, Some(&mut params)) }
            .map_err(|_| CAPTURE_ERROR)?;
        Ok(Self {
            vs: vs.ok_or(CAPTURE_ERROR)?,
            ps: ps.ok_or(CAPTURE_ERROR)?,
            sampler: sampler.ok_or(CAPTURE_ERROR)?,
            rasterizer: rasterizer.ok_or(CAPTURE_ERROR)?,
            params: params.ok_or(CAPTURE_ERROR)?,
            target: None,
            src_copy: None,
        })
    }

    fn ensure_target(
        &mut self,
        device: &ID3D11Device,
        width: u32,
        height: u32,
    ) -> Result<&BlitTarget, &'static str> {
        let valid = self
            .target
            .as_ref()
            .is_some_and(|target| target.width == width && target.height == height);
        if !valid {
            let output = create_texture(
                device,
                width,
                height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                D3D11_USAGE_DEFAULT,
                D3D11_BIND_RENDER_TARGET.0 as u32,
                0,
            )?;
            let mut rtv = None;
            unsafe { device.CreateRenderTargetView(&output, None, Some(&mut rtv)) }
                .map_err(|_| CAPTURE_ERROR)?;
            self.target = Some(BlitTarget {
                width,
                height,
                output,
                rtv: rtv.ok_or(CAPTURE_ERROR)?,
            });
        }
        Ok(self.target.as_ref().expect("blit target populated"))
    }

    fn ensure_srv(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        src: &ID3D11Texture2D,
        src_width: u32,
        src_height: u32,
    ) -> Result<(ID3D11ShaderResourceView, DXGI_FORMAT), &'static str> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { src.GetDesc(&mut desc) };
        if (desc.BindFlags & D3D11_BIND_SHADER_RESOURCE.0 as u32) != 0 {
            let mut srv = None;
            if unsafe { device.CreateShaderResourceView(src, None, Some(&mut srv)) }.is_ok()
                && let Some(srv) = srv
            {
                return Ok((srv, desc.Format));
            }
            check_device_healthy(device)?;
        }
        let valid = self.src_copy.as_ref().is_some_and(|copy| {
            copy.width == src_width && copy.height == src_height && copy.format == desc.Format
        });
        if !valid {
            let texture = create_texture(
                device,
                src_width,
                src_height,
                desc.Format,
                D3D11_USAGE_DEFAULT,
                D3D11_BIND_SHADER_RESOURCE.0 as u32,
                0,
            )?;
            let mut srv = None;
            unsafe { device.CreateShaderResourceView(&texture, None, Some(&mut srv)) }
                .map_err(|_| CAPTURE_ERROR)?;
            self.src_copy = Some(BlitSourceCopy {
                width: src_width,
                height: src_height,
                format: desc.Format,
                texture,
                srv: srv.ok_or(CAPTURE_ERROR)?,
            });
        }
        let copy = self.src_copy.as_ref().expect("blit source copy populated");
        unsafe { context.CopyResource(&copy.texture, src) };
        Ok((copy.srv.clone(), desc.Format))
    }

    fn scale(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        src: &ID3D11Texture2D,
        req: ScaleRequest,
        color_info: DisplayColorInfo,
    ) -> Result<ID3D11Texture2D, &'static str> {
        let (srv, format) = self.ensure_srv(device, context, src, req.src_width, req.src_height)?;
        self.ensure_target(device, req.dst_width, req.dst_height)?;
        let target = self.target.as_ref().expect("blit target populated");
        let is_hdr = format == DXGI_FORMAT_R16G16B16A16_FLOAT;
        let inv_sdr_white = if is_hdr {
            1.0 / color_info.sdr_white_scale.max(1.0)
        } else {
            1.0
        };
        let params = BlitParams {
            inv_sdr_white,
            is_hdr: u32::from(is_hdr),
            _pad: [0, 0],
        };
        let viewport = D3D11_VIEWPORT {
            TopLeftX: 0.0,
            TopLeftY: 0.0,
            Width: req.dst_width as f32,
            Height: req.dst_height as f32,
            MinDepth: 0.0,
            MaxDepth: 1.0,
        };
        let rtvs = [Some(target.rtv.clone())];
        let srvs = [Some(srv)];
        let samplers = [Some(self.sampler.clone())];
        let cbuffers = [Some(self.params.clone())];
        let no_rtvs = [None];
        let no_srvs = [None];
        unsafe {
            context.UpdateSubresource(&self.params, 0, None, (&raw const params).cast(), 0, 0);
            context.IASetInputLayout(None);
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.OMSetBlendState(None, None, u32::MAX);
            context.OMSetDepthStencilState(None, 0);
            context.RSSetState(&self.rasterizer);
            context.RSSetViewports(Some(&[viewport]));
            context.OMSetRenderTargets(Some(&rtvs), None);
            context.VSSetShader(&self.vs, None);
            context.PSSetShader(&self.ps, None);
            context.PSSetConstantBuffers(0, Some(&cbuffers));
            context.PSSetSamplers(0, Some(&samplers));
            context.PSSetShaderResources(0, Some(&srvs));
            context.Draw(3, 0);
            context.PSSetShaderResources(0, Some(&no_srvs));
            context.OMSetRenderTargets(Some(&no_rtvs), None);
        }
        Ok(target.output.clone())
    }
}

enum GpuScaler {
    VideoProcessor(VideoProcessorScaler),
    ShaderBlit(ShaderBlitScaler),
}

#[derive(Clone, Copy)]
enum ScalerMode {
    Auto,
    #[cfg(test)]
    VideoProcessorOnly,
    #[cfg(test)]
    ShaderBlitOnly,
}

pub(super) struct FrameProcessor {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    scaler: Option<GpuScaler>,
    mode: ScalerMode,
    color_info: DisplayColorInfo,
    staging: Option<StagingBuffer>,
}

impl FrameProcessor {
    pub(super) fn from_capture_context<D, C>(
        device: &D,
        context: &C,
        color_info: DisplayColorInfo,
    ) -> Result<Self, &'static str> {
        let device: ID3D11Device = unsafe { bridge_com(device)? };
        let context: ID3D11DeviceContext = unsafe { bridge_com(context)? };
        Ok(Self::new(device, context, ScalerMode::Auto, color_info))
    }

    fn new(
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        mode: ScalerMode,
        color_info: DisplayColorInfo,
    ) -> Self {
        Self {
            device,
            context,
            scaler: None,
            mode,
            color_info,
            staging: None,
        }
    }

    pub(super) fn process_frame(
        &mut self,
        frame: &Frame,
    ) -> Result<Option<I420Buffer>, &'static str> {
        let (src_width, src_height) = (frame.width(), frame.height());
        if target_dimensions(src_width, src_height).is_none() {
            return Ok(None);
        }
        let src: ID3D11Texture2D = unsafe { bridge_com(frame.as_raw_texture())? };
        self.process_texture(&src, src_width, src_height)
    }

    fn ensure_staging(&mut self, width: u32, height: u32) -> Result<ID3D11Texture2D, &'static str> {
        let valid = self
            .staging
            .as_ref()
            .is_some_and(|staging| staging.width == width && staging.height == height);
        if !valid {
            let texture = create_texture(
                &self.device,
                width,
                height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                D3D11_USAGE_STAGING,
                0,
                D3D11_CPU_ACCESS_READ.0 as u32,
            )?;
            self.staging = Some(StagingBuffer {
                width,
                height,
                texture,
            });
        }
        Ok(self
            .staging
            .as_ref()
            .expect("staging texture populated")
            .texture
            .clone())
    }

    fn scale_gpu(
        &mut self,
        src: &ID3D11Texture2D,
        req: ScaleRequest,
        is_hdr: bool,
    ) -> Result<ID3D11Texture2D, &'static str> {
        if is_hdr && !matches!(self.scaler, Some(GpuScaler::ShaderBlit(_))) {
            self.scaler = Some(GpuScaler::ShaderBlit(ShaderBlitScaler::new(&self.device)?));
        } else if self.scaler.is_none() {
            let scaler = match self.mode {
                ScalerMode::Auto => {
                    if let Ok(blit) = ShaderBlitScaler::new(&self.device) {
                        GpuScaler::ShaderBlit(blit)
                    } else if let Some(vp) =
                        VideoProcessorScaler::try_new(&self.device, &self.context)
                    {
                        GpuScaler::VideoProcessor(vp)
                    } else {
                        return Err(CAPTURE_ERROR);
                    }
                }
                #[cfg(test)]
                ScalerMode::VideoProcessorOnly => GpuScaler::VideoProcessor(
                    VideoProcessorScaler::try_new(&self.device, &self.context)
                        .ok_or(CAPTURE_ERROR)?,
                ),
                #[cfg(test)]
                ScalerMode::ShaderBlitOnly => {
                    GpuScaler::ShaderBlit(ShaderBlitScaler::new(&self.device)?)
                }
            };
            self.scaler = Some(scaler);
        }

        let result = match self.scaler.as_mut().expect("scaler initialized") {
            GpuScaler::VideoProcessor(vp) => vp.scale(&self.device, &self.context, src, req),
            GpuScaler::ShaderBlit(blit) => {
                blit.scale(&self.device, &self.context, src, req, self.color_info)
            }
        };
        if result.is_ok() {
            return result;
        }
        check_device_healthy(&self.device)?;
        if !is_hdr
            && matches!(self.mode, ScalerMode::Auto)
            && matches!(self.scaler, Some(GpuScaler::VideoProcessor(_)))
        {
            let mut blit = ShaderBlitScaler::new(&self.device)?;
            let scaled = blit.scale(&self.device, &self.context, src, req, self.color_info)?;
            self.scaler = Some(GpuScaler::ShaderBlit(blit));
            return Ok(scaled);
        }
        result
    }

    fn process_texture(
        &mut self,
        src: &ID3D11Texture2D,
        src_width: u32,
        src_height: u32,
    ) -> Result<Option<I420Buffer>, &'static str> {
        let Some((dst_width, dst_height)) = target_dimensions(src_width, src_height) else {
            return Ok(None);
        };
        check_device_healthy(&self.device)?;
        let mut src_desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { src.GetDesc(&mut src_desc) };
        let is_hdr = src_desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT;
        let needs_gpu_pass = is_hdr || src_width > MAX_WIDTH || src_height > MAX_HEIGHT;
        if needs_gpu_pass {
            let scaled = self.scale_gpu(
                src,
                ScaleRequest {
                    src_width,
                    src_height,
                    dst_width,
                    dst_height,
                },
                is_hdr,
            )?;
            let staging = self.ensure_staging(dst_width, dst_height)?;
            unsafe { self.context.CopyResource(&staging, &scaled) };
        } else {
            let staging = self.ensure_staging(dst_width, dst_height)?;
            if dst_width == src_width && dst_height == src_height {
                unsafe { self.context.CopyResource(&staging, src) };
            } else {
                let region = D3D11_BOX {
                    left: 0,
                    top: 0,
                    front: 0,
                    right: dst_width,
                    bottom: dst_height,
                    back: 1,
                };
                unsafe {
                    self.context
                        .CopySubresourceRegion(&staging, 0, 0, 0, 0, src, 0, Some(&region))
                };
            }
        }

        let staging = &self
            .staging
            .as_ref()
            .expect("staging texture populated")
            .texture;
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        if let Err(err) = unsafe {
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
        } {
            if err.code() == E_NOINTERFACE {
                return Err(CAPTURE_ERROR);
            }
            check_device_healthy(&self.device)?;
            return Err(CAPTURE_ERROR);
        }
        let _unmap = MappedTexture {
            context: &self.context,
            texture: staging,
        };
        if mapped.pData.is_null() {
            return Err(CAPTURE_ERROR);
        }
        let row_bytes = (dst_width as usize).checked_mul(4).ok_or(CAPTURE_ERROR)?;
        if (mapped.RowPitch as usize) < row_bytes {
            return Err(CAPTURE_ERROR);
        }
        // libwebrtc::native::yuv_helper::argb_to_i420 checks src.len() >= RowPitch * height.
        let byte_len = (dst_height as usize)
            .checked_mul(mapped.RowPitch as usize)
            .ok_or(CAPTURE_ERROR)?;
        let pixels = unsafe { std::slice::from_raw_parts(mapped.pData.cast::<u8>(), byte_len) };

        Ok(Some(bgra_to_i420(
            pixels,
            mapped.RowPitch,
            dst_width,
            dst_height,
        )))
    }
}

pub(super) fn bgra_to_i420(pixels: &[u8], stride: u32, width: u32, height: u32) -> I420Buffer {
    let mut yuv = I420Buffer::new(width, height);
    let (stride_y, stride_u, stride_v) = yuv.strides();
    let (y, u, v) = yuv.data_mut();
    // libyuv names ARGB in register order. Windows stores these pixels as BGRA bytes.
    argb_to_i420(
        pixels,
        stride,
        y,
        stride_y,
        u,
        stride_u,
        v,
        stride_v,
        width as i32,
        height as i32,
    );
    yuv
}

#[cfg(test)]
mod tests {
    use super::*;
    use livekit::webrtc::prelude::VideoBuffer;
    use std::time::Instant;
    use windows::Win32::{
        Foundation::HMODULE,
        Graphics::Direct3D::{
            D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP, D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_11_1,
        },
        Graphics::Direct3D11::D3D11_SUBRESOURCE_DATA,
    };

    fn create_test_device() -> (ID3D11Device, ID3D11DeviceContext) {
        let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
        for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
            let mut device = None;
            let mut context = None;
            let result = unsafe {
                D3D11CreateDevice(
                    None,
                    driver,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
            };
            if result.is_ok()
                && let (Some(device), Some(context)) = (device, context)
            {
                return (device, context);
            }
        }
        panic!("no D3D11 device available for tests");
    }

    fn create_bgra_texture(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        fill_fn: impl Fn(u32, u32) -> [u8; 4],
    ) -> ID3D11Texture2D {
        let mut data = vec![0u8; (width * height * 4) as usize];
        for y in 0..height {
            for x in 0..width {
                let idx = ((y * width + x) * 4) as usize;
                let px = fill_fn(x, y);
                data[idx..idx + 4].copy_from_slice(&px);
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let init = D3D11_SUBRESOURCE_DATA {
            pSysMem: data.as_ptr().cast(),
            SysMemPitch: width * 4,
            SysMemSlicePitch: 0,
        };
        let mut texture = None;
        unsafe { device.CreateTexture2D(&desc, Some(&init), Some(&mut texture)) }.unwrap();
        texture.unwrap()
    }

    #[test]
    fn target_dimensions_preserves_aspect_aligns_to_4_and_discards_tiny_frames() {
        assert_eq!(target_dimensions(0, 0), None);
        assert_eq!(target_dimensions(2, 2), None);
        assert_eq!(target_dimensions(3, 1080), None);
        assert_eq!(target_dimensions(1920, 3), None);

        assert_eq!(target_dimensions(3840, 2160), Some((1920, 1080)));
        assert_eq!(target_dimensions(2560, 1440), Some((1920, 1080)));
        assert_eq!(target_dimensions(1920, 1080), Some((1920, 1080)));
        assert_eq!(target_dimensions(3440, 1440), Some((1920, 804)));
        assert_eq!(target_dimensions(1600, 1200), Some((1440, 1080)));
        assert_eq!(target_dimensions(1080, 1920), Some((608, 1080)));
        assert_eq!(target_dimensions(600, 1080), Some((600, 1080)));
        assert_eq!(target_dimensions(1003, 701), Some((1000, 700)));
        assert_eq!(target_dimensions(4, 4), Some((4, 4)));
        assert_eq!(target_dimensions(5, 7), Some((4, 4)));
    }

    fn verify_quadrants(yuv: &I420Buffer) {
        let (w, h) = (yuv.width(), yuv.height());
        let (sy, su, sv) = yuv.strides();
        let (y, u, v) = yuv.data();
        let sample = |px: u32, py: u32| -> (u8, u8, u8) {
            let yi = (py * sy + px) as usize;
            let ci = ((py / 2) * su + (px / 2)) as usize;
            let vi = ((py / 2) * sv + (px / 2)) as usize;
            (y[yi], u[ci], v[vi])
        };
        // Top-left: red (B=0, G=0, R=255) -> high V, low U.
        let (_, tl_u, tl_v) = sample(w / 4, h / 4);
        assert!(
            tl_v > 180 && tl_u < 120,
            "top-left red mismatch: u={tl_u} v={tl_v}"
        );
        // Top-right: green (B=0, G=255, R=0) -> low U, low V, bright Y.
        let (tr_y, tr_u, tr_v) = sample(w * 3 / 4, h / 4);
        assert!(
            tr_y > 120 && tr_u < 100 && tr_v < 100,
            "top-right green mismatch: y={tr_y} u={tr_u} v={tr_v}"
        );
        // Bottom-left: blue (B=255, G=0, R=0) -> high U, low V.
        let (_, bl_u, bl_v) = sample(w / 4, h * 3 / 4);
        assert!(
            bl_u > 180 && bl_v < 130,
            "bottom-left blue mismatch: u={bl_u} v={bl_v}"
        );
        // Bottom-right: white (255,255,255) -> bright Y, neutral U/V.
        let (br_y, br_u, br_v) = sample(w * 3 / 4, h * 3 / 4);
        assert!(
            br_y > 220 && (118..=138).contains(&br_u) && (118..=138).contains(&br_v),
            "bottom-right white mismatch: y={br_y} u={br_u} v={br_v}"
        );
    }

    fn run_resize_matrix(mode: ScalerMode) {
        let (device, context) = create_test_device();
        let mut processor =
            FrameProcessor::new(device.clone(), context, mode, DisplayColorInfo::default());
        let cases = [
            (3840, 2160, 1920, 1080),
            (1280, 720, 1280, 720),
            (2560, 1440, 1920, 1080),
            (3440, 1440, 1920, 804),
            (1600, 1200, 1440, 1080),
            (1080, 1920, 608, 1080),
            (1003, 701, 1000, 700),
            (900, 1600, 608, 1080),
        ];
        for (src_w, src_h, exp_w, exp_h) in cases {
            let tex = create_bgra_texture(&device, src_w, src_h, |x, y| {
                match (x < src_w / 2, y < src_h / 2) {
                    (true, true) => [0, 0, 255, 255],
                    (false, true) => [0, 255, 0, 255],
                    (true, false) => [255, 0, 0, 255],
                    (false, false) => [255, 255, 255, 255],
                }
            });
            let yuv = processor
                .process_texture(&tex, src_w, src_h)
                .unwrap()
                .expect("expected output frame");
            assert_eq!((yuv.width(), yuv.height()), (exp_w, exp_h));
            verify_quadrants(&yuv);
        }
        // Tiny frame is discarded cleanly.
        let tiny = create_bgra_texture(&device, 3, 3, |_, _| [255, 255, 255, 255]);
        assert!(processor.process_texture(&tiny, 3, 3).unwrap().is_none());
    }

    #[test]
    fn gpu_shader_blit_scales_resizes_and_converts_colors() {
        run_resize_matrix(ScalerMode::ShaderBlitOnly);
    }

    #[test]
    fn gpu_video_processor_scales_resizes_and_converts_colors_when_supported() {
        let (device, context) = create_test_device();
        if VideoProcessorScaler::try_new(&device, &context).is_some() {
            run_resize_matrix(ScalerMode::VideoProcessorOnly);
        }
    }

    #[test]
    fn parse_display_color_info_handles_sdr_and_hdr_white_levels() {
        assert_eq!(
            parse_display_color_info(0b01, Some(4500)),
            DisplayColorInfo {
                hdr_enabled: false,
                sdr_white_scale: 1.0,
            }
        );
        assert_eq!(
            parse_display_color_info(0b11, Some(4500)),
            DisplayColorInfo {
                hdr_enabled: true,
                sdr_white_scale: 4.5,
            }
        );
        assert_eq!(
            parse_display_color_info(0b11, None),
            DisplayColorInfo {
                hdr_enabled: true,
                sdr_white_scale: 1.0,
            }
        );
        assert_eq!(
            parse_display_color_info(0b11, Some(500)),
            DisplayColorInfo {
                hdr_enabled: true,
                sdr_white_scale: 1.0,
            }
        );
    }

    fn f32_to_f16(value: f32) -> u16 {
        let bits = value.to_bits();
        let sign = ((bits >> 31) & 1) as u16;
        let exp = ((bits >> 23) & 0xff) as i32;
        let frac = bits & 0x7f_ffff;
        if exp == 0 {
            return sign << 15;
        }
        let half_exp = exp - 127 + 15;
        if half_exp <= 0 {
            let shift = (1 - half_exp) as u32;
            if shift > 10 {
                return sign << 15;
            }
            let m = ((0x80_0000 | frac) >> (13 + shift)) as u16;
            return (sign << 15) | m;
        }
        if half_exp >= 31 {
            return (sign << 15) | 0x7bff;
        }
        (sign << 15) | ((half_exp as u16) << 10) | ((frac >> 13) as u16)
    }

    fn srgb_to_linear(channel: u8) -> f32 {
        let c = f32::from(channel) / 255.0;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    }

    fn create_rgba16f_texture(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        fill_fn: impl Fn(u32, u32) -> [f32; 4],
    ) -> ID3D11Texture2D {
        let mut data = vec![0u16; (width * height * 4) as usize];
        for y in 0..height {
            for x in 0..width {
                let idx = ((y * width + x) * 4) as usize;
                let px = fill_fn(x, y);
                for ch in 0..4 {
                    data[idx + ch] = f32_to_f16(px[ch]);
                }
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_R16G16B16A16_FLOAT,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let init = D3D11_SUBRESOURCE_DATA {
            pSysMem: data.as_ptr().cast(),
            SysMemPitch: width * 8,
            SysMemSlicePitch: 0,
        };
        let mut texture = None;
        unsafe { device.CreateTexture2D(&desc, Some(&init), Some(&mut texture)) }.unwrap();
        texture.unwrap()
    }

    #[test]
    fn gpu_hdr_rgba16f_normalizes_sdr_white_and_matches_sdr_reference() {
        let (device, context) = create_test_device();
        let sdr_scale = 4.5f32;
        let hdr_info = DisplayColorInfo {
            hdr_enabled: true,
            sdr_white_scale: sdr_scale,
        };
        let mut hdr_proc =
            FrameProcessor::new(device.clone(), context.clone(), ScalerMode::Auto, hdr_info);
        let mut sdr_proc = FrameProcessor::new(
            device.clone(),
            context.clone(),
            ScalerMode::Auto,
            DisplayColorInfo::default(),
        );

        let colors: [(&str, [u8; 3]); 4] = [
            ("sidebar", [16, 21, 18]),
            ("selected", [40, 55, 33]),
            ("live", [198, 48, 60]),
            ("white", [255, 255, 255]),
        ];
        for (src_w, src_h, exp_w, exp_h) in [(2560, 1440, 1920, 1080), (1280, 720, 1280, 720)] {
            for (name, [r, g, b]) in colors {
                let hdr_tex = create_rgba16f_texture(&device, src_w, src_h, |_, _| {
                    [
                        srgb_to_linear(r) * sdr_scale,
                        srgb_to_linear(g) * sdr_scale,
                        srgb_to_linear(b) * sdr_scale,
                        1.0,
                    ]
                });
                let sdr_tex = create_bgra_texture(&device, src_w, src_h, |_, _| [b, g, r, 255]);
                let hdr_yuv = hdr_proc
                    .process_texture(&hdr_tex, src_w, src_h)
                    .unwrap()
                    .unwrap();
                let sdr_yuv = sdr_proc
                    .process_texture(&sdr_tex, src_w, src_h)
                    .unwrap()
                    .unwrap();
                assert_eq!((hdr_yuv.width(), hdr_yuv.height()), (exp_w, exp_h));
                let sample = |yuv: &I420Buffer| {
                    let (sy, su, sv) = yuv.strides();
                    let (y, u, v) = yuv.data();
                    let (px, py) = (exp_w / 2, exp_h / 2);
                    (
                        y[(py * sy + px) as usize],
                        u[((py / 2) * su + (px / 2)) as usize],
                        v[((py / 2) * sv + (px / 2)) as usize],
                    )
                };
                let (hy, hu, hv) = sample(&hdr_yuv);
                let (sy, su, sv) = sample(&sdr_yuv);
                assert!(
                    hy.abs_diff(sy) <= 2 && hu.abs_diff(su) <= 2 && hv.abs_diff(sv) <= 2,
                    "HDR mismatch for {name} at {src_w}x{src_h}: hdr=({hy},{hu},{hv}) sdr=({sy},{su},{sv})"
                );
            }
        }
    }

    #[test]
    fn staging_texture_is_reused_across_identical_dimensions() {
        let (device, context) = create_test_device();
        let mut processor = FrameProcessor::new(
            device.clone(),
            context,
            ScalerMode::Auto,
            DisplayColorInfo::default(),
        );
        let tex = create_bgra_texture(&device, 2560, 1440, |x, y| {
            [(x & 0xff) as u8, (y & 0xff) as u8, 128, 255]
        });
        assert!(
            processor
                .process_texture(&tex, 2560, 1440)
                .unwrap()
                .is_some()
        );
        let first_raw = processor.staging.as_ref().unwrap().texture.as_raw();
        assert!(
            processor
                .process_texture(&tex, 2560, 1440)
                .unwrap()
                .is_some()
        );
        let second_raw = processor.staging.as_ref().unwrap().texture.as_raw();
        assert_eq!(first_raw, second_raw);
        let other = create_bgra_texture(&device, 1280, 720, |_, _| [0, 128, 255, 255]);
        assert!(
            processor
                .process_texture(&other, 1280, 720)
                .unwrap()
                .is_some()
        );
        let resized = processor.staging.as_ref().unwrap();
        assert_eq!((resized.width, resized.height), (1280, 720));
    }

    #[test]
    #[ignore = "manual performance benchmark for SS-2/SS-3"]
    fn benchmark_old_cpu_vs_new_gpu_pipeline() {
        let (device, context) = create_test_device();
        for (src_w, src_h) in [(2560u32, 1440u32), (3840u32, 2160u32)] {
            let tex = create_bgra_texture(&device, src_w, src_h, |x, y| {
                [
                    ((x * 3) & 0xff) as u8,
                    ((y * 5) & 0xff) as u8,
                    (((x + y) * 2) & 0xff) as u8,
                    255,
                ]
            });
            let frames = 60usize;

            // Old CPU path: per-frame staging texture + full readback + full I420 + CPU scale.
            let old_start = Instant::now();
            for _ in 0..frames {
                let staging = create_texture(
                    &device,
                    src_w,
                    src_h,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                    D3D11_USAGE_STAGING,
                    0,
                    D3D11_CPU_ACCESS_READ.0 as u32,
                )
                .unwrap();
                unsafe { context.CopyResource(&staging, &tex) };
                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                unsafe {
                    context
                        .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                        .unwrap()
                };
                let bytes = unsafe {
                    std::slice::from_raw_parts(
                        mapped.pData.cast::<u8>(),
                        (src_h * mapped.RowPitch) as usize,
                    )
                };
                let mut yuv = I420Buffer::new(src_w, src_h);
                let (sy, su, sv) = yuv.strides();
                let (y, u, v) = yuv.data_mut();
                argb_to_i420(
                    bytes,
                    mapped.RowPitch,
                    y,
                    sy,
                    u,
                    su,
                    v,
                    sv,
                    src_w as i32,
                    src_h as i32,
                );
                let _scaled = yuv.scale(1920, 1080);
                unsafe { context.Unmap(&staging, 0) };
            }
            let old_ms = old_start.elapsed().as_secs_f64() * 1000.0 / frames as f64;
            let old_mb_per_frame = (f64::from(src_w * src_h * 4)
                + f64::from(src_w * src_h * 3 / 2)
                + f64::from(1920 * 1080 * 3 / 2))
                / (1024.0 * 1024.0);

            for (label, mode) in [
                ("auto(blit/vp)", ScalerMode::Auto),
                ("shader_blit", ScalerMode::ShaderBlitOnly),
            ] {
                let mut processor = FrameProcessor::new(
                    device.clone(),
                    context.clone(),
                    mode,
                    DisplayColorInfo::default(),
                );
                // Warmup compiles shaders / creates cached GPU resources once.
                let _ = processor.process_texture(&tex, src_w, src_h).unwrap();
                let new_start = Instant::now();
                for _ in 0..frames {
                    let yuv = processor
                        .process_texture(&tex, src_w, src_h)
                        .unwrap()
                        .unwrap();
                    assert_eq!((yuv.width(), yuv.height()), (1920, 1080));
                }
                let new_ms = new_start.elapsed().as_secs_f64() * 1000.0 / frames as f64;
                let new_mb_per_frame = (f64::from(1920 * 1080 * 4)
                    + f64::from(1920 * 1080 * 3 / 2))
                    / (1024.0 * 1024.0);
                println!(
                    "BENCH {src_w}x{src_h} {label}: old={old_ms:.2}ms/f ({:.1}fps, {old_mb_per_frame:.1}MB/f) new={new_ms:.2}ms/f ({:.1}fps, {new_mb_per_frame:.1}MB/f) speedup={:.2}x",
                    1000.0 / old_ms,
                    1000.0 / new_ms,
                    old_ms / new_ms,
                );
            }
        }
    }
}
