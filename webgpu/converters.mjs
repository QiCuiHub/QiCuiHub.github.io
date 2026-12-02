export const ZERO_EXP = -1000000000;

const POW2_52 = 4503599627370496; // 2^52
const POW2_54 = 18014398509481984; // 2^54 (lifts subnormal f64 to normal)
const INV_POW2_49 = 2 ** -49;
const LOG10_2 = Math.log10(2);

const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const u32View = new Uint32Array(f64Buf);

const fePackBuf = new ArrayBuffer(8);
const fePackF32 = new Float32Array(fePackBuf);
const fePackI32 = new Int32Array(fePackBuf);
const fePackU32 = new Uint32Array(fePackBuf);

const FloatExpProto = {
    *[Symbol.iterator]() {
        let m = Math.fround(this.m);
        let e = this.e;

        if (Math.abs(m) >= 2.0) {
            m *= 0.5;
            e += 1;
        }

        fePackF32[0] = m;
        fePackI32[1] = e;

        yield fePackU32[0];
        yield fePackU32[1];
    },
    mul(factor) {
        return makeFloatExp(this.m * factor, this.e);
    },
    div(factor) {
        return makeFloatExp(this.m / factor, this.e);
    },
    toFixedDelta(k, precBits) {
        return floatExpMulToFixed(this, k, precBits);
    },
    get exp10() {
        return this.m === 0 ? 0 : Math.floor(Math.log10(Math.abs(this.m)) + this.e * LOG10_2);
    },
    toExponential(digits = 10) {
        if (this.m === 0) return (0).toExponential(digits);

        const log10 = Math.log10(Math.abs(this.m)) + this.e * LOG10_2;
        let e10 = Math.floor(log10);
        let m10 = Math.pow(10, log10 - e10);
        let mantStr = m10.toFixed(digits);

        if (mantStr.startsWith('10')) {
            mantStr = (m10 / 10).toFixed(digits);
            e10 += 1;
        }

        const sign = this.m < 0 ? '-' : '';
        const expSign = e10 >= 0 ? '+' : '';

        return `${sign}${mantStr}e${expSign}${e10}`;
    }
};

export function makeFloatExp(val, expOffset = 0) {
    const obj = Object.create(FloatExpProto);

    if (val === 0 || !Number.isFinite(val)) {
        obj.m = 0.0;
        obj.e = ZERO_EXP;

        return obj;
    }

    f64View[0] = val;
    let hi = u32View[1];
    let rawExp = (hi >>> 20) & 0x7ff;

    if (rawExp === 0) {
        f64View[0] = val * POW2_54;
        hi = u32View[1];
        rawExp = ((hi >>> 20) & 0x7ff) - 54;
    }

    u32View[1] = (hi & 0x800fffff) | (1023 << 20);
    obj.m = f64View[0];
    obj.e = rawExp - 1023 + expOffset;

    return obj;
}

export function floatExpMulToFixed(fe, k, precBits) {
    const prod = makeFloatExp(fe.m * k, fe.e);
    if (prod.m === 0) return 0n;

    const mant = BigInt(prod.m * POW2_52);
    const shift = prod.e + precBits - 52;

    if (shift >= 0) return mant << BigInt(shift);
    if (shift <= -53) return 0n;

    return mant >> BigInt(-shift);
}

export function numberToFixed(n, precBits) {
    return floatExpMulToFixed({ m: 1.0, e: 0 }, n, precBits);
}

export function fixedToDecimal(val, precBits, digits) {
    const abs = val < 0n ? -val : val;
    const pBig = BigInt(precBits);

    const scaled = ((abs * (10n ** BigInt(digits))) + (1n << (pBig - 1n))) >> pBig;
    const sign = val < 0n && scaled !== 0n ? '-' : '';

    if (digits === 0) return `${sign}${scaled}`;

    const str = scaled.toString().padStart(digits + 1, '0');
    return `${sign}${str.slice(0, -digits)}.${str.slice(-digits)}`;
}

function writeComplexExp(zr, zi, precBits, f32View, i32View, base) {
    let re = 0.0, im = 0.0, e = ZERO_EXP;
    const absR = zr < 0n ? -zr : zr;
    const absI = zi < 0n ? -zi : zi;
    const maxAbs = absR > absI ? absR : absI;

    if (maxAbs !== 0n) {
        const hex = maxAbs.toString(16);
        const bits = (hex.length - 1) * 4 + (32 - Math.clz32(parseInt(hex[0], 16)));
        const shift = bits - 50;

        if (shift > 0) {
            const s = BigInt(shift);
            re = Math.fround(Number(zr >> s) * INV_POW2_49);
            im = Math.fround(Number(zi >> s) * INV_POW2_49);
        } else {
            const invScale = Math.pow(2, -(bits - 1));
            re = Math.fround(Number(zr) * invScale);
            im = Math.fround(Number(zi) * invScale);
        }

        e = bits - 1 - precBits;
        if (Math.max(Math.abs(re), Math.abs(im)) >= 2.0) {
            re *= 0.5;
            im *= 0.5;
            e += 1;
        }
    }

    f32View[base] = re;
    f32View[base + 1] = im;
    i32View[base + 2] = e;
    i32View[base + 3] = 0;
    return e;
}

let defaultOrbitBuffer = new ArrayBuffer(65536 * 16);

export function computeReferenceOrbit(cx, cy, maxIter, precBits = 128, outBuffer = null) {
    const byteLength = (maxIter + 1) * 16;

    let buffer;
    if (outBuffer && outBuffer.byteLength >= byteLength) {
        buffer = outBuffer;
    } else {
        if (defaultOrbitBuffer.byteLength < byteLength) {
            defaultOrbitBuffer = new ArrayBuffer(Math.max(byteLength, 65536 * 16));
        }
        buffer = defaultOrbitBuffer;
    }

    const f32View = new Float32Array(buffer);
    const i32View = new Int32Array(buffer);

    // Z_0 = (0, 0) for Zhuoran rebasing
    f32View[0] = 0.0;
    f32View[1] = 0.0;
    i32View[2] = ZERO_EXP;
    i32View[3] = 0;

    const pBig = BigInt(precBits);
    const pMinus1 = pBig - 1n;

    let zr = cx;
    let zi = cy;
    let len = 1;
    let escapeIter = maxIter;

    for (let i = 0; i < maxIter; i++) {
        const base = (i + 1) * 4;
        const e = writeComplexExp(zr, zi, precBits, f32View, i32View, base);
        len = i + 1;

        if (e >= 2) {
            const re = f32View[base];
            const im = f32View[base + 1];
            const norm2 = (re * re + im * im) * Math.pow(2, Math.min(e, 30) * 2);
            if (escapeIter === maxIter && norm2 >= 55) {
                escapeIter = Math.max(1, i);
            }
            if (norm2 >= 4096) {
                break;
            }
        }

        const nextZr = (((zr + zi) * (zr - zi)) >> pBig) + cx;
        zi = ((zr * zi) >> pMinus1) + cy;
        zr = nextZr;
    }

    return {
        buffer,
        byteLength: (len + 1) * 16,
        length: len,
        escapeIter
    };
}
