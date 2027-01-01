/**
 * Replaceable bounded media extraction interface (Phase II-4B.0).
 * Extractors receive a Blob and a media range, and must return a bounded 16kHz mono PCM slice.
 * They must never decode the whole long file to PCM, upload user audio, or return unbounded buffers.
 */
export type MediaExtractionMethod = 'wav_pcm_slice' | 'mp3_frame_slice' | 'bounded_compressed_decode';

export type MediaExtractionRequest = Readonly<{
  assetId: string;
  assetVersion?: string;
  format?: string;
  fileName?: string;
  startMs: number;
  endMs: number;
  /** Decoder pre-roll context before target start (bounded by extractor). */
  preRollMs?: number;
  signal?: AbortSignal;
}>;

export type ExtractedPcmSlice = Readonly<{
  pcm16: Uint8Array;
  sampleRate: 16000;
  channels: 1;
  durationMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
  method: MediaExtractionMethod;
  preRollMsUsed: number;
  decodedBytes: number;
  framesDecoded?: number;
  cacheHit?: boolean;
  containerDurationMs?: number;
}>;

export interface BoundedMediaExtractor {
  readonly id: string;
  readonly methods: readonly MediaExtractionMethod[];
  supports(blobSize: number, request: MediaExtractionRequest): boolean;
  extract(blob: Blob, request: MediaExtractionRequest): Promise<ExtractedPcmSlice>;
}

/** Registry allows swapping extraction implementations (e.g. future WebCodecs or local worker decoder). */
export class BoundedMediaExtractorRegistry {
  private extractors: BoundedMediaExtractor[] = [];
  register(extractor: BoundedMediaExtractor): void {
    this.extractors = [extractor, ...this.extractors.filter((e) => e.id !== extractor.id)];
  }
  setExtractors(extractors: readonly BoundedMediaExtractor[]): void {
    this.extractors = [...extractors];
  }
  list(): readonly BoundedMediaExtractor[] { return [...this.extractors]; }
  async extract(blob: Blob, request: MediaExtractionRequest): Promise<ExtractedPcmSlice> {
    if (request.signal?.aborted) throw Error('CANCELLED');
    const extractor = this.extractors.find((e) => e.supports(blob.size, request));
    if (!extractor) throw Error('UNSUPPORTED_AUDIO_FORMAT');
    return extractor.extract(blob, request);
  }
}
export const mediaExtractors = new BoundedMediaExtractorRegistry();
