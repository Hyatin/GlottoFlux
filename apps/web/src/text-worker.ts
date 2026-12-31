import { prepareTextImport, type TextImportInput } from '@glottoflux/application';

type WorkerRequest = {
  id: number;
  input: Omit<TextImportInput, 'files'> & {
    files: Array<{ name: string; buffer: ArrayBuffer }>;
  };
};

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const { id, input } = ev.data;
  try {
    self.postMessage({ id, stage: 'decode', progress: 20 });
    const files = input.files.map((f) => ({ name: f.name, bytes: new Uint8Array(f.buffer) }));
    self.postMessage({ id, stage: input.format === 'epub' ? 'epub-parse' : 'decode', progress: 45 });
    const result = await prepareTextImport({ ...input, files });
    self.postMessage({ id, stage: 'chapters', progress: 85 });
    if (result.ok) {
      self.postMessage({ id, done: true, progress: 100, result: result.value });
    } else {
      self.postMessage({ id, done: true, progress: 100, error: result.error.code });
    }
  } catch (e) {
    self.postMessage({
      id,
      done: true,
      progress: 100,
      error: e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'IMPORT_FAILED',
    });
  }
};
