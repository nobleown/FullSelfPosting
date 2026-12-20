'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const config = require('../config');
const { AppError } = require('../errors');

/**
 * FFmpeg 편집 엔진 (작업지시서 제13장)
 * 최종 출력: 3:4 / 720×960(최소 540×720) / 5~10초 / H.264 yuv420p / 무음 / faststart
 */
function exec(bin, args, { timeoutMs = 180000, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(new AppError('FFMPEG_MISSING', { detail: e.message }));
    }
    const out = [];
    let err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    p.on('error', (e) => { clearTimeout(t); reject(new AppError('FFMPEG_MISSING', { detail: e.message })); });
    p.on('close', (code) => {
      clearTimeout(t);
      const buf = Buffer.concat(out);
      if (code === 0) resolve(binary ? buf : buf.toString());
      else reject(new AppError('ENCODE_FAILED', { detail: err.split('\n').filter(Boolean).slice(-3).join(' | ') }));
    });
  });
}

const ff = (args, o) => exec(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], o);

async function available() {
  try {
    const v = await exec(config.ffmpegPath, ['-version'], { timeoutMs: 10000 });
    return { ok: true, version: v.split('\n')[0] };
  } catch (e) {
    return { ok: false, error: e.detail || e.message };
  }
}

const SILENT_TAG = 'ta-silent';
async function probe(file) {
  let json;
  try {
    json = JSON.parse(await exec(config.ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { timeoutMs: 30000 }));
  } catch (e) {
    throw new AppError('FILE_CORRUPT', { detail: e.detail || e.message });
  }
  const v = (json.streams || []).find((s) => s.codec_type === 'video');
  const a = (json.streams || []).find((s) => s.codec_type === 'audio');
  const fpsStr = v?.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v?.r_frame_rate;
  let fps = null;
  if (fpsStr && fpsStr.includes('/')) {
    const [n, d] = fpsStr.split('/').map(Number);
    fps = d ? Math.round((n / d) * 100) / 100 : null;
  }
  const duration = Number(json.format?.duration || v?.duration) || null;
  // 이 앱이 넣은 "무음 소리 트랙"인지 (silentAudio 가 표시를 붙임)
  const silent = !!a && [a.tags?.handler_name, a.tags?.title, a.tags?.HANDLER_NAME, a.tags?.TITLE].some((t) => String(t || '').includes(SILENT_TAG));
  return {
    width: v?.width || null, height: v?.height || null, fps, duration,
    codec: v?.codec_name || null, pix_fmt: v?.pix_fmt || null, has_audio: !!a, audio_codec: a?.codec_name || null,
    silent_audio: silent, audible: !!a && !silent,
    format: json.format?.format_name || null,
    is_image: /image2|png_pipe|jpeg_pipe|webp_pipe|mjpeg/.test(json.format?.format_name || '') || ['mjpeg', 'png', 'webp'].includes(v?.codec_name) && (!duration || duration < 0.1),
  };
}

/** 지각 해시(dHash 64bit) — 중복/유사 이미지 판정 */
async function dhash(file) {
  const raw = await ff(['-i', file, '-frames:v', '1', '-vf', 'scale=9:8:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1'], { binary: true, timeoutMs: 30000 });
  if (raw.length < 72) return null;
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += raw[y * 9 + x] > raw[y * 9 + x + 1] ? '1' : '0';
  return BigInt(`0b${bits}`).toString(16).padStart(16, '0');
}

function hamming(a, b) {
  if (!a || !b) return 64;
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let c = 0;
  while (x) { c += Number(x & 1n); x >>= 1n; }
  return c;
}

async function thumbnail(input, out, atSec = 0.5) {
  await ff(['-ss', String(atSec), '-i', input, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', out], { timeoutMs: 30000 });
  return out;
}

/**
 * 프레이밍 결정: 가로형 소스를 3:4로 변환할 때 단순 중앙 크롭을 사용하지 않는다.
 * bbox(상품+손 영역, 0~1 비율)가 크롭 창 안에 들어가면 그 위치로 크롭, 아니면 안전 패딩.
 */
function decideFraming(srcW, srcH, outW, outH, bbox) {
  const srcRatio = srcW / srcH;
  const outRatio = outW / outH;
  if (Math.abs(srcRatio - outRatio) < 0.01) return { mode: 'scale' };
  if (srcRatio < outRatio) return { mode: 'crop_v', y: 0.5 }; // 더 세로형 → 위아래 소폭 크롭
  const cropWidthRatio = outRatio / srcRatio; // 소스 가로 대비 크롭 창 비율
  if (!bbox) return { mode: 'pad', reason: '상품 위치 정보 없음 → 손실 방지를 위해 안전 패딩' };
  const bw = bbox.x2 - bbox.x1;
  if (bw > cropWidthRatio * 0.95) return { mode: 'pad', reason: '상품/손 영역이 3:4 크롭 창보다 넓음 → 안전 패딩' };
  const center = (bbox.x1 + bbox.x2) / 2;
  const x = Math.min(Math.max(center - cropWidthRatio / 2, 0), 1 - cropWidthRatio);
  return { mode: 'crop', x: x / (1 - cropWidthRatio || 1), reason: '상품 중심 크롭' };
}

function framingFilter(framing, w, h, fps) {
  const base = `fps=${fps},setsar=1`;
  switch (framing.mode) {
    case 'crop':
      return `scale=-2:${h}:flags=lanczos,crop=${w}:${h}:(iw-${w})*${framing.x.toFixed(4)}:0,${base}`;
    case 'crop_v':
      return `scale=${w}:-2:flags=lanczos,crop=${w}:${h}:0:(ih-${h})*${(framing.y ?? 0.5).toFixed(4)},${base}`;
    case 'pad':
      // 흐린 배경 + 원본 전체(contain) — 상품 정보 손실 방지
      return `split=2[bg][fg];[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=20:2,eq=brightness=-0.04[b];[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos[f];[b][f]overlay=(W-w)/2:(H-h)/2,${base}`;
    default:
      return `scale=${w}:${h}:flags=lanczos,${base}`;
  }
}

// 스레드 2개로 묶음: 기본값(CPU 수 × 1.5)은 서버에 보이는 CPU가 많으면 메모리(512MB)를 넘길 수 있다
const ENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '2', '-pix_fmt', 'yuv420p', '-an'];

/** 클립 정규화: 구간 자르기 + 프레이밍 + fps 통일 + 무음 */
async function normalizeClip(input, out, { w, h, fps, start = 0, duration, framing }) {
  const args = [];
  if (start > 0) args.push('-ss', String(start));
  args.push('-i', input);
  if (duration) args.push('-t', String(duration));
  args.push('-filter_complex', `[0:v]${framingFilter(framing || { mode: 'pad' }, w, h, fps)}[v]`, '-map', '[v]', ...ENC, out);
  await ff(args);
  return out;
}

/** 이미지 모션: 단순 줌/이동만 허용 (실제 작동 영상처럼 보이지 않도록) */
async function imageMotion(image, out, { w, h, fps, duration, motion = 'zoom_in' }) {
  const frames = Math.max(1, Math.round(duration * fps));
  const z = {
    zoom_in: `z='min(1+0.10*on/${frames},1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
    zoom_out: `z='max(1.10-0.10*on/${frames},1.0)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
    pan_lr: `z='1.08':x='(iw-iw/zoom)*on/${frames}':y='ih/2-(ih/zoom/2)'`,
    pan_ud: `z='1.08':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*on/${frames}'`,
  }[motion] || '';
  const pre = `split=2[bg][fg];[bg]scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2},boxblur=30:2[b];[fg]scale=${w * 2}:${h * 2}:force_original_aspect_ratio=decrease[f];[b][f]overlay=(W-w)/2:(H-h)/2`;
  await ff(['-loop', '1', '-i', image, '-filter_complex', `[0:v]${pre},zoompan=${z}:d=${frames}:s=${w}x${h}:fps=${fps},setsar=1,format=yuv420p[v]`, '-map', '[v]', '-frames:v', String(frames), ...ENC, out]);
  return out;
}

async function concat(clips, out, { maxDuration } = {}) {
  if (clips.length === 1 && !maxDuration) {
    await ff(['-i', clips[0], '-c', 'copy', '-movflags', '+faststart', out]);
    return out;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-concat-'));
  const list = path.join(dir, 'list.txt');
  fs.writeFileSync(list, clips.map((c) => `file '${c.replace(/'/g, "'\\''")}'`).join('\n'));
  const args = ['-f', 'concat', '-safe', '0', '-i', list];
  if (maxDuration) args.push('-t', String(maxDuration));
  args.push(...ENC, '-movflags', '+faststart', out);
  try {
    await ff(args);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

/** 검수용 프레임 추출: 시작·25·50·75%·마지막 */
async function extractFrames(video, duration, points = [0, 0.25, 0.5, 0.75, 1], { width = 480 } = {}) {
  const frames = [];
  for (const p of points) {
    const t = Math.max(0, Math.min(duration - 0.1, duration * p));
    const buf = await ff(['-ss', t.toFixed(2), '-i', video, '-frames:v', '1', '-vf', `scale=${Math.round(width / 2) * 2}:-2`, '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { binary: true, timeoutMs: 30000 });
    frames.push({ at: Number(t.toFixed(2)), buffer: buf, mime: 'image/jpeg' });
  }
  return frames;
}

/** 최종 출력 규격 검증 */
function validateOutputSpec(info, { minW = 540, minH = 720, minSeconds = 4.9 } = {}) {
  const issues = [];
  if (!info.width || !info.height) issues.push('영상 스트림 없음');
  else {
    if (info.width * 4 !== info.height * 3) issues.push(`화면 비율 3:4 아님 (${info.width}×${info.height})`);
    if (info.width < minW || info.height < minH) issues.push(`최소 해상도 미달 (${info.width}×${info.height})`);
  }
  if (!(info.duration >= minSeconds && info.duration <= 10.1)) issues.push(`영상 길이 ${Math.round(minSeconds)}~10초 아님 (${info.duration?.toFixed?.(2)}초)`);
  if (info.codec !== 'h264') issues.push(`코덱 H.264 아님 (${info.codec})`);
  if (info.pix_fmt !== 'yuv420p') issues.push(`픽셀 형식 yuv420p 아님 (${info.pix_fmt})`);
  if (info.audible ?? info.has_audio) issues.push('음성 트랙 포함'); // 무음 소리 트랙은 괜찮음
  return { ok: issues.length === 0, issues };
}

/**
 * 영상을 무음 영상으로 바꾸기 (원래 2026-12-10 요청으로 모든 영상에 썼으나, 2026-12-19부터는
 * 예약에서 '무음'을 체크한 발행용 사본과 소리 트랙 없는 영상의 무음 트랙 추가에만 쓴다).
 * 원래 소리 트랙(있으면)을 빼고, 소리가 전혀 없는 진짜 무음 소리 트랙(AAC, 스테레오)을 넣는다.
 * → 소리 트랙이 아예 없는 영상처럼 "음소거" 표시가 붙지 않고, 소리를 켜도 아무 소리가 나지 않는 영상이 된다.
 * 화면은 다시 인코딩하지 않고 그대로 옮긴다(빠르고 메모리 적게). 그대로 옮기지 못하는 파일이면 H.264로 다시 인코딩.
 * encode=false 면 다시 인코딩하지 않고 실패를 돌려준다 (예전 영상 일괄 변환용).
 */
async function silentAudio(input, dir, ext = 'mp4', { duration = null, encode = true } = {}) {
  let e = String(ext || 'mp4').toLowerCase();
  if (!['mp4', 'mov', 'm4v', 'webm', 'mkv'].includes(e)) e = 'mp4';
  const matroska = ['webm', 'mkv'].includes(e);
  const out = path.join(dir, `silent.${e}`);
  const t = Number(duration) > 0 ? ['-t', String(Math.ceil(Number(duration) * 100) / 100)] : [];
  // webm 은 AAC 를 못 담아 Opus 무음으로
  const silence = ['-f', 'lavfi', ...t, '-i', `anullsrc=channel_layout=stereo:sample_rate=${matroska ? 48000 : 44100}`];
  const tag = ['-metadata:s:a:0', `handler_name=${SILENT_TAG}`, '-metadata:s:a:0', `title=${SILENT_TAG}`];
  try {
    await ff(['-i', input, ...silence, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', ...(matroska ? ['-c:a', 'libopus', '-b:a', '32k'] : ['-c:a', 'aac', '-b:a', '64k']),
      '-shortest', '-map_metadata', '0', ...tag, '-sn', '-dn', ...(matroska ? [] : ['-movflags', '+faststart']), out], { timeoutMs: 600000 });
    return out;
  } catch (err) {
    if (!encode) throw err;
    const mp4 = path.join(dir, 'silent-enc.mp4');
    // 메모리 512MB 서버: 스레드 1개·짧은 미리보기로 묶음 (linkimport.threadsVideo 와 같은 설정)
    await ff(['-threads', '1', '-i', input, '-f', 'lavfi', ...t, '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100', '-map', '0:v:0', '-map', '1:a:0',
      '-filter_threads', '1', '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '1',
      '-x264-params', 'rc-lookahead=5:mbtree=0:sync-lookahead=0', '-c:a', 'aac', '-b:a', '64k', '-shortest', '-map_metadata', '0', ...tag, '-sn', '-dn', '-movflags', '+faststart', mp4], { timeoutMs: 1800000 });
    return mp4;
  }
}

/**
 * 영상 맨 앞에 지정한 시점(atSec)의 정지 프레임을 hold 초 동안 붙인다 (2026-12-16).
 * Threads·Facebook 처럼 thumb_offset 을 지원하지 않는 곳에서 첫 썸네일을 맞추는 용도.
 * 원래 소리는 hold 만큼 뒤로 밀어 화면과 맞춘다 (소리가 없으면 무음 영상).
 */
async function prependFrame(input, out, { atSec = 0, hold = 0.12 } = {}) {
  const info = await probe(input);
  if (!info.width || !info.height) throw new AppError('FILE_CORRUPT', { message: '영상 크기를 확인하지 못했어요.' });
  const w = info.width - (info.width % 2);
  const h = info.height - (info.height % 2);
  const fps = Number(info.fps) > 0 ? Number(info.fps) : 30;
  const dur = Number(info.duration) || 0;
  const sec = Math.max(0, Math.min(Number(atSec) || 0, dur > 0.2 ? dur - 0.1 : 0));
  const holdSec = Math.max(0.05, Math.min(Number(hold) || 0.12, 1));
  const ms = Math.round(holdSec * 1000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-lead-'));
  try {
    const frame = path.join(dir, 'frame.png');
    // 메모리 512MB 서버(CPU 16코어 노출): 프레임 추출과 본 인코딩 모두 스레드·필터 스레드를 1로 묶는다 (linkimport·silentAudio 와 같은 기준)
    await ff(['-threads', '1', '-ss', sec.toFixed(3), '-i', input, '-filter_threads', '1', '-filter_complex_threads', '1', '-frames:v', '1', frame], { timeoutMs: 30000 });
    const graph = `[0:v]fps=${fps},scale=${w}:${h},setsar=1,format=yuv420p[v0];[1:v]fps=${fps},scale=${w}:${h},setsar=1,format=yuv420p[v1];[v0][v1]concat=n=2:v=1:a=0[v]`;
    const args = ['-threads', '1', '-loop', '1', '-t', String(holdSec), '-i', frame, '-threads', '1', '-i', input,
      '-filter_threads', '1', '-filter_complex_threads', '1',
      '-filter_complex', info.has_audio ? `${graph};[1:a]adelay=${ms}:all=1[a]` : graph, '-map', '[v]'];
    if (info.has_audio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '128k',
      ...(info.silent_audio ? ['-metadata:s:a:0', `handler_name=${SILENT_TAG}`, '-metadata:s:a:0', `title=${SILENT_TAG}`] : [])); // 무음 트랙 표시 유지
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '1', '-x264-params', 'rc-lookahead=5:mbtree=0:sync-lookahead=0', '-pix_fmt', 'yuv420p');
    if (!info.has_audio) args.push('-an');
    args.push('-movflags', '+faststart', out);
    await ff(args, { timeoutMs: 300000 });
    return { out, at: Number(sec.toFixed(3)), hold: holdSec };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { silentAudio, SILENT_TAG, available, probe, dhash, hamming, thumbnail, decideFraming, framingFilter, normalizeClip, imageMotion, concat, extractFrames, validateOutputSpec, prependFrame, ff, ENC };
