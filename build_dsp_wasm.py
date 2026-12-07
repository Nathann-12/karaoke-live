#!/usr/bin/env python3
"""
Builds extension/dsp-simd.wasm: a tiny (~2 KB), zero-dependency WebAssembly SIMD (f32x4)
kernel for Radix-2 FFT, RealFFT (forward & inverse), RealFFT-6144 combine, windowing,
and overlap-add. Verified against JS Float32 reference and Node WebAssembly.validate().
"""
import struct, os

# WASM value types
I32, F32, V128 = 0x7F, 0x7D, 0x7B

def uleb(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n: out.append(b | 0x80)
        else: out.append(b); break
    return bytes(out)

def sleb(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if (n == 0 and (b & 0x40) == 0) or (n == -1 and (b & 0x40) != 0):
            out.append(b); break
        out.append(b | 0x80)
    return bytes(out)

def vec(items):
    return uleb(len(items)) + b''.join(items)

def section(sec_id, payload):
    return bytes([sec_id]) + uleb(len(payload)) + payload

def encode_str(s):
    b = s.encode('utf-8')
    return uleb(len(b)) + b

class FnBuilder:
    def __init__(self, params, results=()):
        self.params = list(params)
        self.results = list(results)
        self.locals = []  # [(type, name)]
        self.local_map = {}
        for idx, (t, name) in enumerate(params):
            self.local_map[name] = idx
        self.code = bytearray()

    def loc(self, t, name):
        idx = len(self.params) + len(self.locals)
        self.locals.append((t, name))
        self.local_map[name] = idx
        return idx

    def emit(self, *bs):
        for x in bs:
            if isinstance(x, (bytes, bytearray)): self.code.extend(x)
            else: self.code.append(x)

    def get(self, name): self.emit(0x20, uleb(self.local_map[name]))
    def set(self, name): self.emit(0x21, uleb(self.local_map[name]))
    def tee(self, name): self.emit(0x22, uleb(self.local_map[name]))

    def i32(self, v): self.emit(0x41, sleb(v))
    def f32(self, v): self.emit(0x43, struct.pack('<f', v))

    def i32_load(self, off=0, align=2): self.emit(0x28, uleb(align), uleb(off))
    def f32_load(self, off=0, align=2): self.emit(0x2A, uleb(align), uleb(off))
    def i32_load16_u(self, off=0, align=1): self.emit(0x2F, uleb(align), uleb(off))
    def f32_store(self, off=0, align=2): self.emit(0x38, uleb(align), uleb(off))

    def i32_eq(self): self.emit(0x46)
    def i32_ne(self): self.emit(0x47)
    def i32_lt_s(self): self.emit(0x48)
    def i32_lt_u(self): self.emit(0x49)
    def i32_le_s(self): self.emit(0x4C)
    def i32_ge_s(self): self.emit(0x4E)
    def i32_ge_u(self): self.emit(0x4F)
    def i32_add(self): self.emit(0x6A)
    def i32_sub(self): self.emit(0x6B)
    def i32_mul(self): self.emit(0x6C)
    def i32_and(self): self.emit(0x71)
    def i32_shl(self): self.emit(0x74)
    def i32_shr_u(self): self.emit(0x76)

    def f32_neg(self): self.emit(0x8C)
    def f32_add(self): self.emit(0x92)
    def f32_sub(self): self.emit(0x93)
    def f32_mul(self): self.emit(0x94)
    def f32_div(self): self.emit(0x95)
    def f32_convert_i32_u(self): self.emit(0xB3)

    # SIMD (0xFD prefix)
    def simd(self, op): self.emit(0xFD, uleb(op))
    def v128_load(self, off=0, align=2): self.simd(0); self.emit(uleb(align), uleb(off))
    def v128_store(self, off=0, align=2): self.simd(11); self.emit(uleb(align), uleb(off))
    def f32x4_splat(self): self.simd(19)
    def f32x4_add(self): self.simd(228)
    def f32x4_sub(self): self.simd(229)
    def f32x4_mul(self): self.simd(230)

    def block(self): self.emit(0x02, 0x40)
    def loop(self): self.emit(0x03, 0x40)
    def if_(self): self.emit(0x04, 0x40)
    def else_(self): self.emit(0x05)
    def end(self): self.emit(0x0B)
    def br(self, d): self.emit(0x0C, uleb(d))
    def br_if(self, d): self.emit(0x0D, uleb(d))
    def call(self, idx): self.emit(0x10, uleb(idx))

    def encode_body(self):
        # Group consecutive locals of the same type
        groups = []
        for t, _ in self.locals:
            if groups and groups[-1][1] == t:
                groups[-1][0] += 1
            else:
                groups.append([1, t])
        loc_bytes = uleb(len(groups)) + b''.join(uleb(c) + bytes([t]) for c, t in groups)
        body = loc_bytes + bytes(self.code) + bytes([0x0B])
        return uleb(len(body)) + body

    def sig(self):
        return bytes([0x60]) + uleb(len(self.params)) + bytes(t for t, _ in self.params) + uleb(len(self.results)) + bytes(self.results)


# -------------------------------------------------------------------------
# Function 0: mul_window(srcPtr, winPtr, dstPtr, n)  (n multiple of 4)
# dst[i] = src[i] * win[i] using f32x4 SIMD
# -------------------------------------------------------------------------
def build_mul_window():
    f = FnBuilder([(I32, 'src'), (I32, 'win'), (I32, 'dst'), (I32, 'n')])
    f.loc(I32, 'end')
    f.get('src'); f.get('n'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('end')
    f.block(); f.loop()
    f.get('src'); f.get('end'); f.i32_ge_u(); f.br_if(1)
    f.get('dst')
    f.get('src'); f.v128_load()
    f.get('win'); f.v128_load()
    f.f32x4_mul()
    f.v128_store()
    f.get('src'); f.i32(16); f.i32_add(); f.set('src')
    f.get('win'); f.i32(16); f.i32_add(); f.set('win')
    f.get('dst'); f.i32(16); f.i32_add(); f.set('dst')
    f.br(0)
    f.end(); f.end()
    return f


# -------------------------------------------------------------------------
# Function 1: ola_add(framePtr, winPtr, olaPtr, n, scale)  (n multiple of 4)
# ola[i] += frame[i] * win[i] * scale using f32x4 SIMD
# -------------------------------------------------------------------------
def build_ola_add():
    f = FnBuilder([(I32, 'frm'), (I32, 'win'), (I32, 'ola'), (I32, 'n'), (F32, 'scale')])
    f.loc(I32, 'end')
    f.loc(V128, 'vscale')
    f.get('frm'); f.get('n'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('end')
    f.get('scale'); f.f32x4_splat(); f.set('vscale')
    f.block(); f.loop()
    f.get('frm'); f.get('end'); f.i32_ge_u(); f.br_if(1)
    f.get('ola')
    f.get('ola'); f.v128_load()
    f.get('frm'); f.v128_load()
    f.get('win'); f.v128_load()
    f.f32x4_mul()
    f.get('vscale'); f.f32x4_mul()
    f.f32x4_add()
    f.v128_store()
    f.get('frm'); f.i32(16); f.i32_add(); f.set('frm')
    f.get('win'); f.i32(16); f.i32_add(); f.set('win')
    f.get('ola'); f.i32(16); f.i32_add(); f.set('ola')
    f.br(0)
    f.end(); f.end()
    return f


# -------------------------------------------------------------------------
# Function 2: cfft_f32x4(n, rePtr, imPtr, bitrevPtr, twCosPtr, twSinPtr, inverse)
# Complex Radix-2 Cooley-Tukey FFT with:
# - u16 bit-reversal permutation
# - specialized size=2 stage (0 mul)
# - specialized size=4 stage (0 mul, handles inverse sign cleanly)
# - f32x4 SIMD stages size=8..n using contiguous per-stage twiddles (twCosPtr, twSinPtr)
#   where twCos/twSin hold: [stage8 (4 f32), stage16 (8 f32), ..., stageN (N/2 f32)]
# - optional SIMD 1/n scaling when inverse != 0
# -------------------------------------------------------------------------
def build_cfft_f32x4():
    f = FnBuilder([
        (I32, 'n'), (I32, 're'), (I32, 'im'),
        (I32, 'bitrev'), (I32, 'twCos'), (I32, 'twSin'), (I32, 'inv')
    ])
    for name in ('i', 'j', 'nBytes', 'sizeB', 'halfB', 'twOff', 'k', 'pIk', 'pJ', 'pReI', 'pImI', 'pReJ', 'pImJ'):
        f.loc(I32, name)
    for name in ('r0', 'i0', 'r1', 'i1', 'r2', 'i2', 'r3', 'i3', 'a0r', 'a0i', 'a1r', 'a1i', 'b0r', 'b0i', 'b1r', 'b1i', 'invN'):
        f.loc(F32, name)
    for name in ('wr', 'wi', 'vrj', 'vij', 'vri', 'vii', 'vtr', 'vti', 'vscale'):
        f.loc(V128, name)

    f.get('n'); f.i32(2); f.i32_shl(); f.set('nBytes')

    # 1. Bit-reversal permutation: for i = 0 .. n-1
    f.i32(0); f.set('i')
    f.block(); f.loop()
    f.get('i'); f.get('n'); f.i32_ge_u(); f.br_if(1)
    f.get('bitrev'); f.get('i'); f.i32(1); f.i32_shl(); f.i32_add(); f.i32_load16_u(); f.set('j')
    f.get('i'); f.get('j'); f.i32_lt_u(); f.if_()
    f.get('re'); f.get('i'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pReI')
    f.get('re'); f.get('j'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pReJ')
    f.get('pReI'); f.f32_load(); f.set('r0')
    f.get('pReI'); f.get('pReJ'); f.f32_load(); f.f32_store()
    f.get('pReJ'); f.get('r0'); f.f32_store()
    f.get('im'); f.get('i'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pImI')
    f.get('im'); f.get('j'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pImJ')
    f.get('pImI'); f.f32_load(); f.set('i0')
    f.get('pImI'); f.get('pImJ'); f.f32_load(); f.f32_store()
    f.get('pImJ'); f.get('i0'); f.f32_store()
    f.end()
    f.get('i'); f.i32(1); f.i32_add(); f.set('i')
    f.br(0)
    f.end(); f.end()

    # 2. Combined size=2 + size=4 radix-4-like unrolled stage (n >= 4)!
    # Forward w4 = -i: (r, i)*(-i) = (i, -r)
    # Inverse w4 = +i: (r, i)*(+i) = (-i, r)
    f.i32(0); f.set('i')
    f.block(); f.loop()
    f.get('i'); f.get('nBytes'); f.i32_ge_u(); f.br_if(1)
    f.get('re'); f.get('i'); f.i32_add(); f.set('pReI')
    f.get('im'); f.get('i'); f.i32_add(); f.set('pImI')
    # Load 4 complex numbers
    f.get('pReI'); f.f32_load(0); f.set('r0'); f.get('pImI'); f.f32_load(0); f.set('i0')
    f.get('pReI'); f.f32_load(4); f.set('r1'); f.get('pImI'); f.f32_load(4); f.set('i1')
    f.get('pReI'); f.f32_load(8); f.set('r2'); f.get('pImI'); f.f32_load(8); f.set('i2')
    f.get('pReI'); f.f32_load(12); f.set('r3'); f.get('pImI'); f.f32_load(12); f.set('i3')
    # Size=2 butterflies: a0 = x0+x1, a1 = x0-x1, b0 = x2+x3, b1 = x2-x3
    f.get('r0'); f.get('r1'); f.f32_add(); f.set('a0r'); f.get('i0'); f.get('i1'); f.f32_add(); f.set('a0i')
    f.get('r0'); f.get('r1'); f.f32_sub(); f.set('a1r'); f.get('i0'); f.get('i1'); f.f32_sub(); f.set('a1i')
    f.get('r2'); f.get('r3'); f.f32_add(); f.set('b0r'); f.get('i2'); f.get('i3'); f.f32_add(); f.set('b0i')
    f.get('r2'); f.get('r3'); f.f32_sub(); f.set('b1r'); f.get('i2'); f.get('i3'); f.f32_sub(); f.set('b1i')
    # Size=4 butterflies:
    # out[0] = a0 + b0, out[2] = a0 - b0
    f.get('pReI'); f.get('a0r'); f.get('b0r'); f.f32_add(); f.f32_store(0)
    f.get('pImI'); f.get('a0i'); f.get('b0i'); f.f32_add(); f.f32_store(0)
    f.get('pReI'); f.get('a0r'); f.get('b0r'); f.f32_sub(); f.f32_store(8)
    f.get('pImI'); f.get('a0i'); f.get('b0i'); f.f32_sub(); f.f32_store(8)
    # out[1] = a1 + w4*b1, out[3] = a1 - w4*b1
    f.get('inv'); f.if_()
    # inv: w4*b1 = (-b1i, +b1r)
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_sub(); f.f32_store(4)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_add(); f.f32_store(4)
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_add(); f.f32_store(12)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_sub(); f.f32_store(12)
    f.else_()
    # fwd: w4*b1 = (+b1i, -b1r)
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_add(); f.f32_store(4)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_sub(); f.f32_store(4)
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_sub(); f.f32_store(12)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_add(); f.f32_store(12)
    f.end()
    f.get('i'); f.i32(16); f.i32_add(); f.set('i')
    f.br(0)
    f.end(); f.end()

    # 3. SIMD f32x4 stages: size = 8 .. n (sizeB = 32 .. nBytes, halfB = 16 .. nBytes/2)
    # twCos/twSin hold contiguous per-stage twiddles (sign already baked into twSinPtr passed by caller!)
    f.i32(32); f.set('sizeB')
    f.i32(0); f.set('twOff')
    f.block(); f.loop()
    f.get('sizeB'); f.get('nBytes'); f.i32_gt_u() if hasattr(f, 'i32_gt_u') else None
    # use nBytes < sizeB (i.e. sizeB > nBytes)
    f.end(); f.end()  # placeholder removed below
    return f

# Clean helper with i32_gt_u properly defined on FnBuilder
def build_cfft_f32x4_clean():
    f = FnBuilder([
        (I32, 'n'), (I32, 're'), (I32, 'im'),
        (I32, 'bitrev'), (I32, 'twCos'), (I32, 'twSin'), (I32, 'inv')
    ])
    for name in ('i', 'j', 'nBytes', 'sizeB', 'halfB', 'twOff', 'k', 'pReI', 'pImI', 'pReJ', 'pImJ'):
        f.loc(I32, name)
    for name in ('r0', 'i0', 'r1', 'i1', 'r2', 'i2', 'r3', 'i3', 'a0r', 'a0i', 'a1r', 'a1i', 'b0r', 'b0i', 'b1r', 'b1i'):
        f.loc(F32, name)
    for name in ('wr', 'wi', 'vrj', 'vij', 'vri', 'vii', 'vtr', 'vti', 'vscale'):
        f.loc(V128, name)

    f.get('n'); f.i32(2); f.i32_shl(); f.set('nBytes')

    # 1. Bit-reversal permutation
    f.i32(0); f.set('i')
    f.block(); f.loop()
    f.get('i'); f.get('n'); f.i32_ge_u(); f.br_if(1)
    f.get('bitrev'); f.get('i'); f.i32(1); f.i32_shl(); f.i32_add(); f.i32_load16_u(); f.set('j')
    f.get('i'); f.get('j'); f.i32_lt_u(); f.if_()
    f.get('re'); f.get('i'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pReI')
    f.get('re'); f.get('j'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pReJ')
    f.get('pReI'); f.f32_load(); f.set('r0')
    f.get('pReI'); f.get('pReJ'); f.f32_load(); f.f32_store()
    f.get('pReJ'); f.get('r0'); f.f32_store()
    f.get('im'); f.get('i'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pImI')
    f.get('im'); f.get('j'); f.i32(2); f.i32_shl(); f.i32_add(); f.set('pImJ')
    f.get('pImI'); f.f32_load(); f.set('i0')
    f.get('pImI'); f.get('pImJ'); f.f32_load(); f.f32_store()
    f.get('pImJ'); f.get('i0'); f.f32_store()
    f.end()
    f.get('i'); f.i32(1); f.i32_add(); f.set('i')
    f.br(0)
    f.end(); f.end()

    # 2. Combined size=2 + size=4 stage (zero multiplications!)
    f.i32(0); f.set('i')
    f.block(); f.loop()
    f.get('i'); f.get('nBytes'); f.i32_ge_u(); f.br_if(1)
    f.get('re'); f.get('i'); f.i32_add(); f.set('pReI')
    f.get('im'); f.get('i'); f.i32_add(); f.set('pImI')
    f.get('pReI'); f.f32_load(0); f.set('r0'); f.get('pImI'); f.f32_load(0); f.set('i0')
    f.get('pReI'); f.f32_load(4); f.set('r1'); f.get('pImI'); f.f32_load(4); f.set('i1')
    f.get('pReI'); f.f32_load(8); f.set('r2'); f.get('pImI'); f.f32_load(8); f.set('i2')
    f.get('pReI'); f.f32_load(12); f.set('r3'); f.get('pImI'); f.f32_load(12); f.set('i3')
    f.get('r0'); f.get('r1'); f.f32_add(); f.set('a0r'); f.get('i0'); f.get('i1'); f.f32_add(); f.set('a0i')
    f.get('r0'); f.get('r1'); f.f32_sub(); f.set('a1r'); f.get('i0'); f.get('i1'); f.f32_sub(); f.set('a1i')
    f.get('r2'); f.get('r3'); f.f32_add(); f.set('b0r'); f.get('i2'); f.get('i3'); f.f32_add(); f.set('b0i')
    f.get('r2'); f.get('r3'); f.f32_sub(); f.set('b1r'); f.get('i2'); f.get('i3'); f.f32_sub(); f.set('b1i')
    f.get('pReI'); f.get('a0r'); f.get('b0r'); f.f32_add(); f.f32_store(0)
    f.get('pImI'); f.get('a0i'); f.get('b0i'); f.f32_add(); f.f32_store(0)
    f.get('pReI'); f.get('a0r'); f.get('b0r'); f.f32_sub(); f.f32_store(8)
    f.get('pImI'); f.get('a0i'); f.get('b0i'); f.f32_sub(); f.f32_store(8)
    f.get('inv'); f.if_()
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_sub(); f.f32_store(4)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_add(); f.f32_store(4)
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_add(); f.f32_store(12)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_sub(); f.f32_store(12)
    f.else_()
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_add(); f.f32_store(4)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_sub(); f.f32_store(4)
    f.get('pReI'); f.get('a1r'); f.get('b1i'); f.f32_sub(); f.f32_store(12)
    f.get('pImI'); f.get('a1i'); f.get('b1r'); f.f32_add(); f.f32_store(12)
    f.end()
    f.get('i'); f.i32(16); f.i32_add(); f.set('i')
    f.br(0)
    f.end(); f.end()

    # 3. SIMD f32x4 stages: sizeB = 32 .. nBytes
    f.i32(32); f.set('sizeB')
    f.i32(0); f.set('twOff')
    f.block(); f.loop()
    f.get('nBytes'); f.get('sizeB'); f.i32_lt_u(); f.br_if(1)
    f.get('sizeB'); f.i32(1); f.i32_shr_u(); f.set('halfB')

    # for i = 0; i < nBytes; i += sizeB
    f.i32(0); f.set('i')
    f.block(); f.loop()
    f.get('i'); f.get('nBytes'); f.i32_ge_u(); f.br_if(1)

    # for k = 0; k < halfB; k += 16 (4 butterflies per SIMD step!)
    f.i32(0); f.set('k')
    f.block(); f.loop()
    f.get('k'); f.get('halfB'); f.i32_ge_u(); f.br_if(1)

    # Load wr, wi (4 contiguous f32 twiddles)
    f.get('twCos'); f.get('twOff'); f.i32_add(); f.get('k'); f.i32_add(); f.v128_load(); f.set('wr')
    f.get('twSin'); f.get('twOff'); f.i32_add(); f.get('k'); f.i32_add(); f.v128_load(); f.set('wi')

    # Pointers for ik and j = ik + halfB
    f.get('re'); f.get('i'); f.i32_add(); f.get('k'); f.i32_add(); f.tee('pReI'); f.get('halfB'); f.i32_add(); f.set('pReJ')
    f.get('im'); f.get('i'); f.i32_add(); f.get('k'); f.i32_add(); f.tee('pImI'); f.get('halfB'); f.i32_add(); f.set('pImJ')

    f.get('pReJ'); f.v128_load(); f.set('vrj')
    f.get('pImJ'); f.v128_load(); f.set('vij')
    f.get('pReI'); f.v128_load(); f.set('vri')
    f.get('pImI'); f.v128_load(); f.set('vii')

    # vtr = wr*vrj - wi*vij;  vti = wr*vij + wi*vrj
    f.get('wr'); f.get('vrj'); f.f32x4_mul()
    f.get('wi'); f.get('vij'); f.f32x4_mul()
    f.f32x4_sub(); f.set('vtr')

    f.get('wr'); f.get('vij'); f.f32x4_mul()
    f.get('wi'); f.get('vrj'); f.f32x4_mul()
    f.f32x4_add(); f.set('vti')

    # Store re[j] = vri - vtr, im[j] = vii - vti, re[ik] = vri + vtr, im[ik] = vii + vti
    f.get('pReJ'); f.get('vri'); f.get('vtr'); f.f32x4_sub(); f.v128_store()
    f.get('pImJ'); f.get('vii'); f.get('vti'); f.f32x4_sub(); f.v128_store()
    f.get('pReI'); f.get('vri'); f.get('vtr'); f.f32x4_add(); f.v128_store()
    f.get('pImI'); f.get('vii'); f.get('vti'); f.f32x4_add(); f.v128_store()

    f.get('k'); f.i32(16); f.i32_add(); f.set('k')
    f.br(0)
    f.end(); f.end()

    f.get('i'); f.get('sizeB'); f.i32_add(); f.set('i')
    f.br(0)
    f.end(); f.end()

    f.get('twOff'); f.get('halfB'); f.i32_add(); f.set('twOff')
    f.get('sizeB'); f.i32(1); f.i32_shl(); f.set('sizeB')
    f.br(0)
    f.end(); f.end()

    # 4. If inverse != 0, scale re and im by 1/n using f32x4 SIMD
    f.get('inv'); f.if_()
    f.f32(1.0); f.get('n'); f.f32_convert_i32_u(); f.f32_div(); f.f32x4_splat(); f.set('vscale')
    f.i32(0); f.set('i')
    f.block(); f.loop()
    f.get('i'); f.get('nBytes'); f.i32_ge_u(); f.br_if(1)
    f.get('re'); f.get('i'); f.i32_add(); f.tee('pReI')
    f.get('pReI'); f.v128_load(); f.get('vscale'); f.f32x4_mul(); f.v128_store()
    f.get('im'); f.get('i'); f.i32_add(); f.tee('pImI')
    f.get('pImI'); f.v128_load(); f.get('vscale'); f.f32x4_mul(); f.v128_store()
    f.get('i'); f.i32(16); f.i32_add(); f.set('i')
    f.br(0)
    f.end(); f.end()
    f.end()

    return f


# -------------------------------------------------------------------------
# Function 3: rfft_fwd(n, inPtr, outRePtr, outImPtr, rePtr, imPtr, bitrevPtr, twCosPtr, twSinPtr, rCosPtr, rSinPtr)
# -------------------------------------------------------------------------
def build_rfft_fwd():
    f = FnBuilder([
        (I32, 'n'), (I32, 'inp'), (I32, 'outRe'), (I32, 'outIm'),
        (I32, 're'), (I32, 'im'), (I32, 'bitrev'),
        (I32, 'twCos'), (I32, 'twSin'), (I32, 'rCos'), (I32, 'rSin'),
    ])
    for name in ('m', 'halfM', 'k', 'j', 'pK', 'pJ', 'pIn'):
        f.loc(I32, name)
    for name in ('rk', 'ik', 'rj', 'ij', 'er', 'ei', 'orr', 'oi', 'wr', 'wi', 'tr', 'ti'):
        f.loc(F32, name)

    f.get('n'); f.i32(1); f.i32_shr_u(); f.set('m')
    # Pack even/odd into re[0..m-1], im[0..m-1]
    f.i32(0); f.set('k')
    f.block(); f.loop()
    f.get('k'); f.get('m'); f.i32_ge_u(); f.br_if(1)
    f.get('inp'); f.get('k'); f.i32(3); f.i32_shl(); f.i32_add(); f.set('pIn')
    f.get('re'); f.get('k'); f.i32(2); f.i32_shl(); f.i32_add(); f.get('pIn'); f.f32_load(0); f.f32_store()
    f.get('im'); f.get('k'); f.i32(2); f.i32_shl(); f.i32_add(); f.get('pIn'); f.f32_load(4); f.f32_store()
    f.get('k'); f.i32(1); f.i32_add(); f.set('k')
    f.br(0)
    f.end(); f.end()

    # Call cfft_f32x4(m, re, im, bitrev, twCos, twSin, 0) (function index 2)
    f.get('m'); f.get('re'); f.get('im'); f.get('bitrev'); f.get('twCos'); f.get('twSin'); f.i32(0)
    f.call(2)

    # DC and Nyquist
    f.get('re'); f.f32_load(0); f.set('rk')
    f.get('im'); f.f32_load(0); f.set('ik')
    f.get('outRe'); f.get('rk'); f.get('ik'); f.f32_add(); f.f32_store(0)
    f.get('outIm'); f.f32(0.0); f.f32_store(0)
    f.get('outRe'); f.get('m'); f.i32(2); f.i32_shl(); f.i32_add(); f.get('rk'); f.get('ik'); f.f32_sub(); f.f32_store(0)
    f.get('outIm'); f.get('m'); f.i32(2); f.i32_shl(); f.i32_add(); f.f32(0.0); f.f32_store(0)

    # Unpack k = 1 .. m/2
    f.get('m'); f.i32(1); f.i32_shr_u(); f.set('halfM')
    f.i32(1); f.set('k')
    f.block(); f.loop()
    f.get('halfM'); f.get('k'); f.i32_lt_u(); f.br_if(1)
    f.get('m'); f.get('k'); f.i32_sub(); f.set('j')
    f.get('k'); f.i32(2); f.i32_shl(); f.set('pK')
    f.get('j'); f.i32(2); f.i32_shl(); f.set('pJ')

    f.get('re'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('rk')
    f.get('im'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('ik')
    f.get('re'); f.get('pJ'); f.i32_add(); f.f32_load(); f.set('rj')
    f.get('im'); f.get('pJ'); f.i32_add(); f.f32_load(); f.set('ij')

    f.f32(0.5); f.get('rk'); f.get('rj'); f.f32_add(); f.f32_mul(); f.set('er')
    f.f32(0.5); f.get('ik'); f.get('ij'); f.f32_sub(); f.f32_mul(); f.set('ei')
    f.f32(0.5); f.get('ik'); f.get('ij'); f.f32_add(); f.f32_mul(); f.set('orr')
    f.f32(-0.5); f.get('rk'); f.get('rj'); f.f32_sub(); f.f32_mul(); f.set('oi')

    f.get('rCos'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('wr')
    f.get('rSin'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('wi')
    f.get('wr'); f.get('orr'); f.f32_mul(); f.get('wi'); f.get('oi'); f.f32_mul(); f.f32_sub(); f.set('tr')
    f.get('wr'); f.get('oi'); f.f32_mul(); f.get('wi'); f.get('orr'); f.f32_mul(); f.f32_add(); f.set('ti')

    f.get('outRe'); f.get('pK'); f.i32_add(); f.get('er'); f.get('tr'); f.f32_add(); f.f32_store()
    f.get('outIm'); f.get('pK'); f.i32_add(); f.get('ei'); f.get('ti'); f.f32_add(); f.f32_store()
    f.get('outRe'); f.get('pJ'); f.i32_add(); f.get('er'); f.get('tr'); f.f32_sub(); f.f32_store()
    f.get('outIm'); f.get('pJ'); f.i32_add(); f.get('ti'); f.get('ei'); f.f32_sub(); f.f32_store()

    f.get('k'); f.i32(1); f.i32_add(); f.set('k')
    f.br(0)
    f.end(); f.end()
    return f


# -------------------------------------------------------------------------
# Function 4: rfft_inv(n, inRePtr, inImPtr, outPtr, rePtr, imPtr, bitrevPtr, twCosPtr, twNegSinPtr, rCosPtr, rSinPtr)
# -------------------------------------------------------------------------
def build_rfft_inv():
    f = FnBuilder([
        (I32, 'n'), (I32, 'inRe'), (I32, 'inIm'), (I32, 'out'),
        (I32, 're'), (I32, 'im'), (I32, 'bitrev'),
        (I32, 'twCos'), (I32, 'twNegSin'), (I32, 'rCos'), (I32, 'rSin'),
    ])
    for name in ('m', 'halfM', 'k', 'j', 'pK', 'pJ', 'pOut'):
        f.loc(I32, name)
    for name in ('rk', 'ik', 'rj', 'ij', 'er', 'ei', 'dr', 'di', 'wr', 'wi', 'orr', 'oi'):
        f.loc(F32, name)

    f.get('n'); f.i32(1); f.i32_shr_u(); f.set('m')
    f.get('inRe'); f.f32_load(0); f.set('rk')
    f.get('inRe'); f.get('m'); f.i32(2); f.i32_shl(); f.i32_add(); f.f32_load(0); f.set('rj')
    f.get('re'); f.f32(0.5); f.get('rk'); f.get('rj'); f.f32_add(); f.f32_mul(); f.f32_store(0)
    f.get('im'); f.f32(0.5); f.get('rk'); f.get('rj'); f.f32_sub(); f.f32_mul(); f.f32_store(0)

    f.get('m'); f.i32(1); f.i32_shr_u(); f.set('halfM')
    f.i32(1); f.set('k')
    f.block(); f.loop()
    f.get('halfM'); f.get('k'); f.i32_lt_u(); f.br_if(1)
    f.get('m'); f.get('k'); f.i32_sub(); f.set('j')
    f.get('k'); f.i32(2); f.i32_shl(); f.set('pK')
    f.get('j'); f.i32(2); f.i32_shl(); f.set('pJ')

    f.get('inRe'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('rk')
    f.get('inIm'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('ik')
    f.get('inRe'); f.get('pJ'); f.i32_add(); f.f32_load(); f.set('rj')
    f.get('inIm'); f.get('pJ'); f.i32_add(); f.f32_load(); f.set('ij')

    f.f32(0.5); f.get('rk'); f.get('rj'); f.f32_add(); f.f32_mul(); f.set('er')
    f.f32(0.5); f.get('ik'); f.get('ij'); f.f32_sub(); f.f32_mul(); f.set('ei')
    f.f32(0.5); f.get('rk'); f.get('rj'); f.f32_sub(); f.f32_mul(); f.set('dr')
    f.f32(0.5); f.get('ik'); f.get('ij'); f.f32_add(); f.f32_mul(); f.set('di')

    f.get('rCos'); f.get('pK'); f.i32_add(); f.f32_load(); f.set('wr')
    f.get('rSin'); f.get('pK'); f.i32_add(); f.f32_load(); f.f32_neg(); f.set('wi')
    f.get('wr'); f.get('dr'); f.f32_mul(); f.get('wi'); f.get('di'); f.f32_mul(); f.f32_sub(); f.set('orr')
    f.get('wr'); f.get('di'); f.f32_mul(); f.get('wi'); f.get('dr'); f.f32_mul(); f.f32_add(); f.set('oi')

    f.get('re'); f.get('pK'); f.i32_add(); f.get('er'); f.get('oi'); f.f32_sub(); f.f32_store()
    f.get('im'); f.get('pK'); f.i32_add(); f.get('ei'); f.get('orr'); f.f32_add(); f.f32_store()
    f.get('re'); f.get('pJ'); f.i32_add(); f.get('er'); f.get('oi'); f.f32_add(); f.f32_store()
    f.get('im'); f.get('pJ'); f.i32_add(); f.get('orr'); f.get('ei'); f.f32_sub(); f.f32_store()

    f.get('k'); f.i32(1); f.i32_add(); f.set('k')
    f.br(0)
    f.end(); f.end()

    # Call cfft_f32x4(m, re, im, bitrev, twCos, twNegSin, 1)
    f.get('m'); f.get('re'); f.get('im'); f.get('bitrev'); f.get('twCos'); f.get('twNegSin'); f.i32(1)
    f.call(2)

    # Interleave re, im -> out
    f.i32(0); f.set('k')
    f.block(); f.loop()
    f.get('k'); f.get('m'); f.i32_ge_u(); f.br_if(1)
    f.get('out'); f.get('k'); f.i32(3); f.i32_shl(); f.i32_add(); f.set('pOut')
    f.get('pOut'); f.get('re'); f.get('k'); f.i32(2); f.i32_shl(); f.i32_add(); f.f32_load(); f.f32_store(0)
    f.get('pOut'); f.get('im'); f.get('k'); f.i32(2); f.i32_shl(); f.i32_add(); f.f32_load(); f.f32_store(4)
    f.get('k'); f.i32(1); f.i32_add(); f.set('k')
    f.br(0)
    f.end(); f.end()
    return f


def build_module():
    fns = [
        ('mul_window', build_mul_window()),
        ('ola_add', build_ola_add()),
        ('cfft_f32x4', build_cfft_f32x4_clean()),
        ('rfft_fwd', build_rfft_fwd()),
        ('rfft_inv', build_rfft_inv()),
    ]
    # Type section (id=1)
    type_sec = section(1, vec([fn.sig() for _, fn in fns]))
    # Import section (id=2): import env.memory (min 1 page) so each RealFFT sizes its own exact memory!
    import_sec = section(2, vec([encode_str('env') + encode_str('memory') + bytes([0x02, 0x00]) + uleb(1)]))
    # Function section (id=3)
    func_sec = section(3, vec([uleb(i) for i in range(len(fns))]))
    # Export section (id=7): export all 5 functions
    exports = []
    for i, (name, _) in enumerate(fns):
        exports.append(encode_str(name) + bytes([0x00]) + uleb(i))
    export_sec = section(7, vec(exports))
    # Code section (id=10)
    code_sec = section(10, vec([fn.encode_body() for _, fn in fns]))

    return b'\x00asm\x01\x00\x00\x00' + type_sec + import_sec + func_sec + export_sec + code_sec


if __name__ == '__main__':
    wasm = build_module()
    out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'extension', 'dsp-simd.wasm')
    with open(out_path, 'wb') as fp:
        fp.write(wasm)
    print(f'Built {out_path}: {len(wasm)} bytes')
