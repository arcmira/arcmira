/** Build a valid synthetic ISO-BMFF ftyp + moov + sidx buffer (v0 or v1, optional 64-bit extended box size).
 * @param {{version?: number, extended?: boolean, timescale?: number, earliest?: number, firstOffset?: number, refs?: {size: number, duration: number, sap?: boolean}[]}} options
 */
export function buildSyntheticIso({ version = 0, extended = false, timescale = 1000, earliest = 0, firstOffset = 0, refs = [] }) {
    const ftyp = Buffer.alloc(16);
    ftyp.writeUInt32BE(16, 0);
    ftyp.write("ftyp", 4, "ascii");
    ftyp.write("isom", 8, "ascii");

    const moov = Buffer.alloc(24);
    moov.writeUInt32BE(24, 0);
    moov.write("moov", 4, "ascii");

    const bodyLen = 4 + 4 + 4 + (version === 0 ? 8 : 16) + 4 + refs.length * 12;
    const headerLen = extended ? 16 : 8;
    const sidxSize = headerLen + bodyLen;
    const sidx = Buffer.alloc(sidxSize);

    if (extended) {
        sidx.writeUInt32BE(1, 0);
        sidx.write("sidx", 4, "ascii");
        sidx.writeBigUInt64BE(BigInt(sidxSize), 8);
    } else {
        sidx.writeUInt32BE(sidxSize, 0);
        sidx.write("sidx", 4, "ascii");
    }

    let p = headerLen;
    sidx[p] = version;
    p += 4; // version + flags
    sidx.writeUInt32BE(1, p); // reference_ID
    p += 4;
    sidx.writeUInt32BE(timescale, p);
    p += 4;
    if (version === 0) {
        sidx.writeUInt32BE(earliest, p); p += 4;
        sidx.writeUInt32BE(firstOffset, p); p += 4;
    } else {
        sidx.writeBigUInt64BE(BigInt(earliest), p); p += 8;
        sidx.writeBigUInt64BE(BigInt(firstOffset), p); p += 8;
    }
    sidx.writeUInt16BE(0, p); p += 2;
    sidx.writeUInt16BE(refs.length, p); p += 2;
    for (const r of refs) {
        sidx.writeUInt32BE(r.size & 0x7fffffff, p); p += 4;
        sidx.writeUInt32BE(r.duration, p); p += 4;
        sidx.writeUInt32BE(r.sap === false ? 0 : 0x80000000, p); p += 4;
    }

    return { buf: Buffer.concat([ftyp, moov, sidx]), initEnd: ftyp.length + moov.length, sidxStart: ftyp.length + moov.length, sidxEnd: ftyp.length + moov.length + sidxSize };
}
