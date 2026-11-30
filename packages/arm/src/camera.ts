// Camera frames through ffmpeg (installed like OrcaSlicer). One frame per snapshot,
// raw RGB on stdout, so no image decoding is needed.
//   Windows: format "dshow", device = the camera's name (ffmpeg -list_devices true -f dshow -i dummy)
//   Linux:   format "v4l2",  device = /dev/video0
// TODO(verify): fixed exposure and white balance. ffmpeg can't set them reliably on
// every camera; on Linux use v4l2-ctl, on Windows the camera's own settings app.
import { spawn } from 'node:child_process';
import type { ArmConfig } from './config.ts';
import type { Image } from './image.ts';

export interface Camera {
  snapshot(): Promise<Image>;
}

export function ffmpegArgs(cam: ArmConfig['camera']): string[] {
  const input = cam.format === 'dshow' ? `video=${cam.device}` : cam.device;
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    cam.format,
    '-video_size',
    `${cam.width}x${cam.height}`,
    '-i',
    input,
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ];
}

export class FfmpegCamera implements Camera {
  constructor(readonly cam: ArmConfig['camera']) {
    if (!cam.device) throw new Error('Set camera.device in config/arm.json.');
  }

  snapshot(): Promise<Image> {
    const { width, height } = this.cam;
    const expected = width * height * 3;
    return new Promise((resolve, reject) => {
      const child = spawn(this.cam.ffmpeg, ffmpegArgs(this.cam), { windowsHide: true });
      const chunks: Buffer[] = [];
      let errText = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Camera timed out.'));
      }, this.cam.timeoutSeconds * 1000);
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.stderr.on('data', (c: Buffer) => (errText += c.toString().slice(0, 2000)));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`Could not start ffmpeg (${this.cam.ffmpeg}): ${e.message}`));
      });
      child.on('close', () => {
        clearTimeout(timer);
        const data = Buffer.concat(chunks);
        if (data.length < expected)
          return reject(
            new Error(`Camera gave no frame. ${errText.trim() || `(${data.length} bytes)`}`)
          );
        resolve({ width, height, channels: 3, data: new Uint8Array(data.subarray(0, expected)) });
      });
    });
  }
}
