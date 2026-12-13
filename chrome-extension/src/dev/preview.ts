import { installMock } from './mock';

const params = new URLSearchParams(location.search);
installMock(params.get('scene') ?? 'ready');
if (params.get('theme')) document.documentElement.dataset.theme = params.get('theme')!;
if (params.get('page') === 'pair') await import('../pair/index');
else await import('../popup/index');
