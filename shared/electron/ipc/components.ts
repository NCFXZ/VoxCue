import { handleDesktop } from './handle';
import type { ComponentService } from '../backend/components/service';
import type { ComponentId } from '../contracts/components';

export function registerComponentIpc(
  service: ComponentService,
  authorize: (event: Electron.IpcMainInvokeEvent) => void,
  authorizeRemove: (event: Electron.IpcMainInvokeEvent) => void = authorize,
  authorizeStatus: (event: Electron.IpcMainInvokeEvent) => void = authorize,
) {
  handleDesktop('components:call', (event, ...args: unknown[]) => {
    if (event.senderFrame !== event.sender.mainFrame || args.length !== 1)
      throw Error('Unauthorized component request');
    const call = args[0];
    if (!call || typeof call !== 'object' || Array.isArray(call))
      throw Error('Invalid component request');
    const value = call as Record<string, unknown>;
    if (value.op === 'status' && Object.keys(value).length === 1) authorizeStatus(event);
    else authorize(event);
    if (value.op === 'remove' || value.op === 'cancel') {
      if (
        Object.keys(value).length !== 2 ||
        !Object.hasOwn(value, 'op') ||
        !Object.hasOwn(value, 'id')
      )
        throw Error('Invalid component request');
      if (value.op === 'cancel' && value.id === 'batch') return service.cancel('batch');
      if (!['speech', 'qwen', 'rag'].includes(value.id as string)) throw Error('Invalid component request');
      if (value.op === 'cancel') return service.cancel(value.id as ComponentId);
      authorizeRemove(event);
      return service.remove(value.id as ComponentId);
    }
    if (value.op === 'download') {
      if (
        !Object.hasOwn(value, 'op') ||
        Object.keys(value).some((key) => !['op', 'id'].includes(key)) ||
        (Object.hasOwn(value, 'id') && !['speech', 'qwen', 'rag'].includes(value.id as string))
      )
        throw Error('Invalid component request');
      return service.download(Object.hasOwn(value, 'id') ? value.id as ComponentId : undefined);
    }
    if (Object.keys(value).length !== 1) throw Error('Invalid component request');
    if (value.op === 'status') return service.status();
    throw Error('Invalid component operation');
  });
}
