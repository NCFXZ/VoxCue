import type { ApiKeyField } from '../../electron/contracts/apiConnections';
import type { SpeechApiProvider, SpeechApiRegion } from '../../electron/contracts/speechApi';

function keys() {
  if (!window.desktop?.speechKeys) throw Error('请在桌面应用中添加语音服务密钥。');
  return window.desktop.speechKeys;
}

export const speechApiKeys = {
  list: async (region?: SpeechApiRegion) => keys().list(region),
  configure: (provider: SpeechApiProvider, requestId: string, field: ApiKeyField, region?: SpeechApiRegion) =>
    keys().configure(provider, requestId, field, region),
  remove: (provider: SpeechApiProvider, region?: SpeechApiRegion) => keys().remove(provider, region),
  open: (provider: SpeechApiProvider, destination: 'keys' | 'billing', region?: SpeechApiRegion) => keys().open(provider, destination, region),
  usage: (provider: SpeechApiProvider, region?: SpeechApiRegion) => keys().usage(provider, region),
};
