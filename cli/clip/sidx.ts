export type SidxReference = {
    offset: number;
    size: number;
    duration: number;
    time: number;
    startsWithSap: boolean;
};

export type IsoBounds = {
    initEnd: number;
    sidxStart: number;
    sidxEnd: number;
    firstSegmentOffset: number;
    complete: boolean;
};

export type SidxWindow = {
    actualStart: number;
    actualEnd: number;
    byteStart: number;
    byteEnd: number;
    refs: SidxReference[];
};

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function toSafeNumber(value: bigint, label: string): number {
    if (value < 0n || value > MAX_SAFE) throw new Error(`sidx ${label} exceeds safe integer range`);
    return Number(value);
}

function readBoxHeader(data: Uint8Array, view: DataView, offset: number): { type: string; headerSize: number; end: number } | undefined {
    if (offset + 8 > data.byteLength) return undefined;
    const rawSize = view.getUint32(offset);
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    if (rawSize === 0) {
        return { type, headerSize: 8, end: data.byteLength };
    }
    if (rawSize === 1) {
        if (offset + 16 > data.byteLength) return undefined;
        const largeSize = view.getBigUint64(offset + 8);
        if (largeSize < 16n) throw new Error(`malformed extended ISO box "${type}"`);
        const end = toSafeNumber(BigInt(offset) + largeSize, "box end");
        return { type, headerSize: 16, end };
    }
    if (rawSize < 8) throw new Error(`malformed ISO box "${type}" size ${rawSize}`);
    return { type, headerSize: 8, end: offset + rawSize };
}

function findBox(data: Uint8Array, targetType: string): { start: number; headerSize: number; end: number } | undefined {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let offset = 0;
    while (offset + 8 <= data.byteLength) {
        const box = readBoxHeader(data, view, offset);
        if (!box) break;
        if (box.type === targetType) return { start: offset, headerSize: box.headerSize, end: box.end };
        if (box.end <= offset || box.end > data.byteLength) break;
        offset = box.end;
    }
    return undefined;
}

export function parseSidx(data: Uint8Array): SidxReference[] {
    const found = findBox(data, "sidx");
    if (!found) throw new Error("sidx box not found");
    if (found.end > data.byteLength) throw new Error("sidx box truncated");

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const bodyStart = found.start + found.headerSize;
    if (bodyStart + 12 > found.end) throw new Error("sidx header truncated");

    const version = data[bodyStart];
    if (version !== 0 && version !== 1) throw new Error(`unsupported sidx version ${version}`);

    let p = bodyStart + 4; // version (1) + flags (3)
    p += 4; // reference_ID
    const timescale = view.getUint32(p);
    p += 4;
    if (timescale === 0) throw new Error("sidx timescale cannot be zero");

    const timeFieldBytes = version === 0 ? 4 : 8;
    if (p + timeFieldBytes * 2 + 4 > found.end) throw new Error("sidx timing fields truncated");

    const earliest = version === 0 ? BigInt(view.getUint32(p)) : view.getBigUint64(p);
    p += timeFieldBytes;
    const firstOffset = version === 0 ? BigInt(view.getUint32(p)) : view.getBigUint64(p);
    p += timeFieldBytes;
    p += 2; // reserved
    const count = view.getUint16(p);
    p += 2;

    if (p + count * 12 > found.end) throw new Error("sidx entries truncated");

    const result: SidxReference[] = [];
    let offset = BigInt(found.end) + firstOffset;
    let time = earliest;

    for (let i = 0; i < count; i++) {
        const ref = view.getUint32(p);
        const duration = view.getUint32(p + 4);
        const sap = view.getUint32(p + 8);
        p += 12;

        const refSize = ref & 0x7fffffff;
        if ((ref & 0x80000000) === 0) {
            if (refSize === 0) throw new Error("sidx segment is empty");
            if (offset <= MAX_SAFE && offset + BigInt(refSize) - 1n > MAX_SAFE) {
                throw new Error("sidx segment end exceeds safe integer range");
            }
            result.push({
                offset: toSafeNumber(offset, "offset"),
                size: refSize,
                duration: duration / timescale,
                time: Number(time) / timescale,
                startsWithSap: Boolean(sap & 0x80000000),
            });
        }
        offset += BigInt(refSize);
        time += BigInt(duration);
    }

    return result;
}

export function findInitAndSidxBounds(data: Uint8Array): IsoBounds {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let offset = 0;
    let initEnd = 0;
    let sidxStart = -1;
    let sidxEnd = -1;

    while (offset + 8 <= data.byteLength) {
        const box = readBoxHeader(data, view, offset);
        if (!box) break;
        if (box.type === "ftyp" || box.type === "moov") {
            initEnd = Math.max(initEnd, box.end);
        } else if (box.type === "sidx") {
            sidxStart = offset;
            sidxEnd = box.end;
            break;
        }
        if (box.end <= offset || box.end > data.byteLength) break;
        offset = box.end;
    }

    if (sidxStart < 0) throw new Error("sidx box not found");
    if (sidxEnd > data.byteLength) {
        return { initEnd, sidxStart, sidxEnd, firstSegmentOffset: sidxEnd, complete: false };
    }

    const sidx = parseSidx(data);
    const firstSegmentOffset = sidx[0]?.offset ?? sidxEnd;
    return {
        initEnd,
        sidxStart,
        sidxEnd,
        firstSegmentOffset,
        complete: firstSegmentOffset <= data.byteLength,
    };
}

export function selectSidxWindow(refs: SidxReference[], startSec: number, endSec: number): SidxWindow {
    if (!refs.length) throw new Error("sidx has no references");

    let first = refs.findIndex((r) => r.time + r.duration > startSec);
    if (first < 0) first = refs.length - 1;
    // Only back up by one segment if the overlapping segment does not begin with a SAP/keyframe.
    if (first > 0 && !refs[first].startsWithSap) {
        first -= 1;
    }

    let last = first;
    while (last + 1 < refs.length && refs[last].time + refs[last].duration < endSec) {
        last++;
    }

    const slice = refs.slice(first, last + 1);
    const firstRef = slice[0];
    const lastRef = slice[slice.length - 1];
    return {
        actualStart: firstRef.time,
        actualEnd: lastRef.time + lastRef.duration,
        byteStart: firstRef.offset,
        byteEnd: lastRef.offset + lastRef.size - 1,
        refs: slice,
    };
}
