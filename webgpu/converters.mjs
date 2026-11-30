BigNumber.config({ DECIMAL_PLACES: 100 });

export const ZERO_EXP = -1000000000;

const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const u32View = new Uint32Array(f64Buf);
const LOG2_10 = Math.log2(10);

const fePackBuf = new ArrayBuffer(8);
const fePackF32 = new Float32Array(fePackBuf);
const fePackI32 = new Int32Array(fePackBuf);
const fePackU32 = new Uint32Array(fePackBuf);

const FloatExpProto = {
    *[Symbol.iterator]() {
        fePackF32[0] = this.m;
        fePackI32[1] = this.e;
        yield fePackU32[0];
        yield fePackU32[1];
    }
};

function makeFloatExp(m, e) {
    const obj = Object.create(FloatExpProto);
    obj.m = m;
    obj.e = e;
    return obj;
}

export function bignumber_to_floatexp(bn) {
    if (!bn || bn.isZero()) {
        return makeFloatExp(0.0, ZERO_EXP);
    }

    const exp10 = bn.e;
    if (exp10 > -300 && exp10 < 300) {
        const val = bn.toNumber();

        if (val === 0) return makeFloatExp(0.0, ZERO_EXP);

        f64View[0] = val;
        const hi = u32View[1];
        const rawExp = (hi >>> 20) & 0x7ff;
    
        if (rawExp > 0) {
            const e = rawExp - 1023;
            u32View[1] = (hi & 0x800fffff) | (1023 << 20);
            let m = Math.fround(f64View[0]);
            if (Math.abs(m) >= 2.0) {
                return makeFloatExp(Math.fround(m * 0.5), e + 1);
            }
            return makeFloatExp(m, e);
        }
    }

    const mant10 = bn.shiftedBy(-exp10).toNumber();
    const sign = mant10 < 0 ? -1 : 1;
    const totalLog2 = Math.log2(Math.abs(mant10)) + exp10 * LOG2_10;

    let e = Math.floor(totalLog2);
    let m = Math.fround(sign * Math.pow(2, totalLog2 - e));

    if (Math.abs(m) >= 2.0) {
        m = Math.fround(m * 0.5);
        e += 1;
    } else if (Math.abs(m) < 1.0 && m !== 0.0) {
        m = Math.fround(m * 2.0);
        e -= 1;
    }

    return makeFloatExp(m, e);
}

export function bignumber_pair_to_complexexp(zr, zi) {
    const rfe = bignumber_to_floatexp(zr);
    const ife = bignumber_to_floatexp(zi);

    if (rfe.e <= ZERO_EXP && ife.e <= ZERO_EXP) {
        return { re: 0.0, im: 0.0, e: ZERO_EXP };
    }

    if (rfe.e >= ife.e) {
        const diff = rfe.e - ife.e;
        const im = diff >= 30 ? 0.0 : Math.fround(ife.m * Math.pow(2, -diff));
        return { re: rfe.m, im, e: rfe.e };
    } else {
        const diff = ife.e - rfe.e;
        const re = diff >= 30 ? 0.0 : Math.fround(rfe.m * Math.pow(2, -diff));
        return { re, im: ife.m, e: ife.e };
    }
}

let defaultOrbitBuffer = new ArrayBuffer(65536 * 16);

export function computeReferenceOrbit(cx, cy, maxIter, decimalPlaces = BigNumber.config().DECIMAL_PLACES, outBuffer = null) {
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

    let zr = cx;
    let zi = cy;
    let len = 1;
    let escapeIter = maxIter;

    for (let i = 0; i < maxIter; i++) {
        const ce = bignumber_pair_to_complexexp(zr, zi);
        const base = (i + 1) * 4;
        f32View[base] = ce.re;
        f32View[base + 1] = ce.im;
        i32View[base + 2] = ce.e;
        i32View[base + 3] = 0;
        len = i + 1;

        if (ce.e >= 2) {
            const norm2 = (ce.re * ce.re + ce.im * ce.im) * Math.pow(2, Math.min(ce.e, 30) * 2);
            if (escapeIter === maxIter && norm2 >= 55) {
                escapeIter = Math.max(1, i);
            }
            if (norm2 >= 4096) {
                break;
            }
        }

        const zr2 = zr.multipliedBy(zr);
        const zi2 = zi.multipliedBy(zi);
        zi = zr.multipliedBy(zi).multipliedBy(2).plus(cy).dp(decimalPlaces);
        zr = zr2.minus(zi2).plus(cx).dp(decimalPlaces);
    }

    return {
        buffer,
        byteLength: (len + 1) * 16,
        length: len,
        escapeIter
    };
}
