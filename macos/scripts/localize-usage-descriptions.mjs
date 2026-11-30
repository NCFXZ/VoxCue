import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

// System permission prompts follow macOS's language, independently of the UI preference.
export const chineseAudioUsageDescriptions = {
  NSMicrophoneUsageDescription:
    'VoxCue 在语音输入或面试中使用麦克风。本机模型在此 Mac 上转写。选择远程语音服务时，音频会发送给所选服务。仅在启用面试录音时将录音保存在本机。',
  NSAudioCaptureUsageDescription:
    'VoxCue 在面试中使用所选设备的系统音频。本机模型在此 Mac 上转写。选择远程语音服务时，音频会发送给所选服务。仅在启用面试录音时将录音保存在本机。',
};

export const englishUsageDescriptions = {
  NSMicrophoneUsageDescription:
    'VoxCue uses your microphone for voice input and interviews. A local model transcribes audio on this Mac. If you choose a remote speech service, VoxCue sends audio to that service. Interview recordings are saved on this Mac only when recording is enabled.',
  NSAudioCaptureUsageDescription:
    'VoxCue uses audio from the selected playback device during an interview. A local model transcribes audio on this Mac. If you choose a remote speech service, VoxCue sends audio to that service. Interview recordings are saved on this Mac only when recording is enabled.',
  NSScreenCaptureUsageDescription:
    'VoxCue captures the current screen only when you click Screenshot. The image is held temporarily and used for an answer only after you click Send. VoxCue does not continuously record your screen.',
};

export async function localizeUsageDescriptions(app) {
  const plist = path.join(app, 'Contents/Info.plist');
  const original = JSON.parse(
    execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }),
  );
  const chinese = {};
  for (const key of Object.keys(englishUsageDescriptions)) {
    if (typeof original[key] !== 'string' || !original[key])
      throw Error('Missing permission description: ' + key);
    chinese[key] = original[key];
  }
  // Preserve each host's existing Chinese descriptions byte for byte.
  for (const [locale, descriptions] of [
    ['en', englishUsageDescriptions],
    ['zh-Hans', chinese],
    ['zh_CN', chinese],
  ]) {
    const directory = path.join(app, 'Contents/Resources', locale + '.lproj');
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'InfoPlist.strings'),
      Object.entries(descriptions)
        .map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)};`)
        .join('\n') + '\n',
    );
  }
  execFileSync('/usr/bin/plutil', [
    '-replace',
    'CFBundleDevelopmentRegion',
    '-string',
    'en',
    plist,
  ]);
}
