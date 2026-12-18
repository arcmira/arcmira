export type Quality = "1080p" | "720p" | "360p";

export type ClipMode = "window" | "clip";

export type ClipRequest = {
    videoId: string;
    start: number;
    end: number;
    quality: Quality;
    exact?: boolean;
    mode?: ClipMode;
    output?: string;
    signal?: AbortSignal;
    onProgress?: (phase: string) => void;
};

export type StreamFormat = {
    [key: string]: any;
    itag?: number;
    format_id?: string;
    url?: string;
    mimeType?: string;
    bitrate?: number;
    width?: number;
    height?: number;
    fps?: number;
    contentLength?: string;
    initRange?: { start: string; end: string };
    indexRange?: { start: string; end: string };
    approxDurationMs?: string;
    http_headers?: Record<string, string>;
};

export type ResolvedStreams = {
    video: StreamFormat;
    audio?: StreamFormat;
    progressive?: StreamFormat;
    duration?: number;
    resolver: string;
    expiresAt?: number;
};

export type ClipResult = {
    data: Buffer;
    resolver: string;
    videoDuration?: number;
    actualStart: number;
    actualEnd: number;
    duration: number;
    itag: string;
    quality: Quality;
    requestedQuality: Quality;
    actualQuality?: Quality;
    qualityDowngraded?: boolean;
    warning?: string;
    width?: number;
    height?: number;
    cache: "HIT" | "MISS";
    exact: boolean;
};

export class ClipError extends Error {
    constructor(message: string, readonly statusCode: number, readonly code: string) {
        super(message);
        this.name = "ClipError";
    }
}
