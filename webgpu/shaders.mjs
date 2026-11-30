// References
// https://mathr.co.uk/web/deep-zoom.html
// SUPERFRACTALTHING MATHS - K.I. MARTIN

const uniformsStruct = `
    struct State {
        offset: vec2<u32>,
        screen: vec2<u32>,
        anchor: vec2<u32>,
        scale_m: f32,
        scale_e: i32,
        ref_length: u32,
        iterations: u32,
        debug: u32,
        ss: u32,
    };

    struct ComplexExp {
        v: vec2<f32>,
        e: i32,
    };

    struct BestAnchor {
        x: u32,
        y: u32,
        iter: u32,
        anchor_iter: u32,
    };
`

export const computeCode = `
    const TWOPI = 6.28318530718;
    const INVERSE_LN2 = 1.44269504089;
    const MAX_REF_ORBIT: u32 = 65534u;
    const ZERO_EXP: i32 = -1000000000;

    ${uniformsStruct}

    struct TestData {
        a: ComplexExp,
        b: ComplexExp,
        norm_a: ComplexExp,
        add_res: ComplexExp,
        mul_res: ComplexExp,
        lt_ab: u32,
        lt_ba: u32,
    };

    struct Candidate {
        iter: u32,
        pixel_idx: u32,
    };

    @group(0) @binding(0) var<storage, read_write> screen_data: array<f32>;
    @group(0) @binding(1) var<uniform> state: State;
    @group(0) @binding(2) var<storage, read_write> test_data: TestData;
    @group(0) @binding(3) var<storage, read_write> iter_data: array<u32>;
    @group(0) @binding(4) var<storage, read_write> candidates: array<Candidate>;
    @group(0) @binding(5) var<storage, read_write> best_anchor: BestAnchor;
    @group(0) @binding(6) var<storage, read> ref_orbit: array<ComplexExp>;

    var<workgroup> s_val: array<u32, 256>;
    var<workgroup> s_idx: array<u32, 256>;

    // ComplexExp Numbers
    fn f32_exp2(e: i32) -> f32 {
        return bitcast<f32>(u32(127 + e) << 23u);
    }

    fn cexp_norm(v: vec2<f32>, e: i32) -> ComplexExp {
        let exp_bits = bitcast<u32>(max(abs(v.x), abs(v.y))) & 0x7F800000u;
        let new_e = e + i32(exp_bits >> 23u) - 127;

        let is_zero = (exp_bits == 0u) | (new_e <= ZERO_EXP / 2);
        let scale = bitcast<f32>(0x7F000000u - exp_bits);

        return ComplexExp(
            select(v * scale, vec2<f32>(0.0, 0.0), is_zero),
            select(new_e, ZERO_EXP, is_zero)
        );
    }

    fn cexp_add(a: ComplexExp, b: ComplexExp) -> ComplexExp {
        let a_ge_b = a.e >= b.e;
        let hi_v = select(b.v, a.v, a_ge_b);
        let hi_e = select(b.e, a.e, a_ge_b);
        let lo_v = select(a.v, b.v, a_ge_b);
        let lo_e = select(a.e, b.e, a_ge_b);

        let diff = hi_e - lo_e;
        if (diff >= 30) {
            return ComplexExp(hi_v, hi_e);
        }

        return cexp_norm(hi_v + lo_v * f32_exp2(-diff), hi_e);
    }

    fn cexp_mul(a: ComplexExp, b: ComplexExp) -> ComplexExp {
        let prod = vec2<f32>(
            a.v.x * b.v.x - a.v.y * b.v.y,
            a.v.x * b.v.y + a.v.y * b.v.x
        );

        return cexp_norm(prod, a.e + b.e);
    }

    fn cexp_lt(a: ComplexExp, b: ComplexExp) -> bool {
        let diff = clamp(a.e - b.e, -2, 2);
        let scale2 = f32_exp2(diff * 2);
        return dot(a.v, a.v) * scale2 < dot(b.v, b.v);
    }

    // ComplexExp Perturbation + Zhuoran Rebasing
    @compute @workgroup_size(8, 8)
    fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
        let scaled_screen = state.screen * state.ss;

        if (global_id.x >= scaled_screen.x || global_id.y >= scaled_screen.y) {
            return;
        }

        let ss_f = f32(state.ss);
        let sub_offset = (ss_f - 1.0) * 0.5;
        let sample = (vec2<f32>(global_id.xy) - sub_offset) / ss_f;

        let d = sample - vec2<f32>(state.anchor);
        let dc = cexp_norm(d * state.scale_m, state.scale_e);

        let ref_len = state.ref_length;
        let max_iter = min(state.iterations, MAX_REF_ORBIT);

        // z_0 = C + dc = ref_orbit[1] + dc
        var delta = dc;
        var m: u32 = 1u;

        var frac: f32 = 0.0;
        var i: u32 = 0u;

        for (; i < max_iter; i ++) {
            let Z = ref_orbit[m];
            let z = cexp_add(Z, delta);

            if (z.e >= 2) {
                let z_scale2 = f32_exp2(min(z.e, 30) * 2);
                let z_norm2 = dot(z.v, z.v) * z_scale2;

                if (z_norm2 >= 55.0) {
                    let log_zn = log(z_norm2);
                    frac = f32(i) - log(log_zn) * INVERSE_LN2;
                    break;
                }
            }

            // Zhuoran rebasing
            let rebase = cexp_lt(z, delta) || (m >= ref_len);
            var a = z; var b = z;

            if (!rebase) {
                a = cexp_add(Z, z);
                b = delta;
            }

            delta = cexp_add(cexp_mul(a, b), dc);
            m = select(m + 1u, 1u, rebase);
        }

        screen_data[global_id.y * scaled_screen.x + global_id.x] = frac / f32(state.iterations) * TWOPI;

        let half_ss = state.ss / 2u;
        if ((global_id.x % state.ss) == half_ss && (global_id.y % state.ss) == half_ss) {
            let p = global_id / state.ss;
            iter_data[p.y * state.screen.x + p.x] = select(state.iterations, max(1u, i), i < max_iter);
        }
    }

    // Tournament Stage A: Full screen -> 1024 Candidates
    @compute @workgroup_size(256)
    fn tournament_a(
        @builtin(global_invocation_id) global_id: vec3<u32>,
        @builtin(local_invocation_id) local_id: vec3<u32>,
        @builtin(workgroup_id) group_id: vec3<u32>
    ) {
        let total_pixels = state.screen.x * state.screen.y;
        let center_idx = state.offset.y * state.screen.x + state.offset.x;

        var best_val: u32 = 0u;
        var best_idx: u32 = center_idx;

        for (var idx = global_id.x; idx < total_pixels; idx += 262144u) {
            let val = iter_data[idx];
            if (val > best_val) {
                best_val = val;
                best_idx = idx;
            }
        }

        let lid = local_id.x;
        s_val[lid] = best_val;
        s_idx[lid] = best_idx;
        workgroupBarrier();

        for (var stride = 128u; stride > 0u; stride >>= 1u) {
            if (lid < stride) {
                if (s_val[lid + stride] > s_val[lid]) {
                    s_val[lid] = s_val[lid + stride];
                    s_idx[lid] = s_idx[lid + stride];
                }
            }
            workgroupBarrier();
        }

        if (lid == 0u) {
            candidates[group_id.x] = Candidate(s_val[0], s_idx[0]);
        }
    }

    // Tournament Stage B: 1024 Candidates -> best_anchor
    @compute @workgroup_size(256)
    fn tournament_b(
        @builtin(local_invocation_id) local_id: vec3<u32>
    ) {
        let lid = local_id.x;
        let center_idx = state.offset.y * state.screen.x + state.offset.x;

        var best_val: u32 = 0u;
        var best_idx: u32 = center_idx;

        for (var i = lid; i < 1024u; i += 256u) {
            let c = candidates[i];
            if (c.iter > best_val) {
                best_val = c.iter;
                best_idx = c.pixel_idx;
            }
        }

        s_val[lid] = best_val;
        s_idx[lid] = best_idx;
        workgroupBarrier();

        for (var stride = 128u; stride > 0u; stride >>= 1u) {
            if (lid < stride) {
                if (s_val[lid + stride] > s_val[lid]) {
                    s_val[lid] = s_val[lid + stride];
                    s_idx[lid] = s_idx[lid + stride];
                }
            }
            workgroupBarrier();
        }

        if (lid == 0u) {
            let w = state.screen.x;
            best_anchor.x = s_idx[0] % w;
            best_anchor.y = s_idx[0] / w;
            best_anchor.iter = s_val[0];
            best_anchor.anchor_iter = iter_data[state.anchor.y * w + state.anchor.x];
        }
    }

    // Used by tests.mjs
    @compute @workgroup_size(1)
    fn test(@builtin(global_invocation_id) global_id: vec3<u32>) {
        test_data.norm_a = cexp_norm(test_data.a.v, test_data.a.e);
        test_data.add_res = cexp_add(test_data.a, test_data.b);
        test_data.mul_res = cexp_mul(test_data.a, test_data.b);
        test_data.lt_ab = select(0u, 1u, cexp_lt(test_data.a, test_data.b));
        test_data.lt_ba = select(0u, 1u, cexp_lt(test_data.b, test_data.a));
    }
`;

export const renderCode = `
    ${uniformsStruct}

    @group(0) @binding(0) var<storage, read> screen_data: array<f32>;
    @group(0) @binding(1) var<uniform> state: State;

    fn get_color(pixel: f32) -> vec3<f32>{
        let R = cos(pixel * 5.8);
        let G = cos(pixel * 5.5);
        let B = cos(pixel * 5.2);

        return 0.5 - vec3<f32>(R, G, B) * 0.5;
    }

    @vertex
    fn vertex(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
        let x = f32((vi & 1u) << 2u) - 1.0;
        let y = f32((vi & 2u) << 1u) - 1.0;

        return vec4<f32>(x, y, 0.0, 1.0);
    }

    @fragment
    fn fragment(@builtin(position) frag_coord: vec4<f32>) -> @location(0) vec4<f32> {
        let p = vec2<u32>(frag_coord.xy);

        if (state.debug != 0u) {
            let d = abs(vec2<i32>(p) - vec2<i32>(state.anchor));
            if (d.x <= 5 && d.y <= 5) {
                return vec4<f32>(0.0, 1.0, 0.0, 1.0);
            }
        }

        var color = vec3<f32>(0.0);
        for (var sy = 0u; sy < state.ss; sy++) {
            let row_offset = (p.y * state.ss + sy) * state.screen.x * state.ss + p.x * state.ss;
            for (var sx = 0u; sx < state.ss; sx++) {
                color += get_color(screen_data[row_offset + sx]);
            }
        }

        return vec4<f32>(color / f32(state.ss * state.ss), 1.0);
    }
`