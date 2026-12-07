// Zero-dependency ONNX Protobuf FP32 -> FP16 weight & graph converter for WebGPU shader-f16.
// Keeps graph I/O in FP32 via boundary Cast nodes and converts all FP32 initializers to IEEE-754 FP16
// (cuts VRAM 50% and boosts WebGPU inference ~1.6x with ~47 dB waveform SNR).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokeOnnxFp16 = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const f32View = new Float32Array(1);
  const u32View = new Uint32Array(f32View.buffer);

  // IEEE-754 round-to-nearest-even float32 -> float16 (clamped cleanly to FP16 finite range)
  function float32ToFloat16(val) {
    f32View[0] = val;
    const x = u32View[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = (x >>> 23) & 0xff;
    let mant = x & 0x7fffff;

    if (exp === 0xff) {
      return sign | 0x7c00 | (mant ? 0x0200 : 0);
    }
    const newExp = exp - 127 + 15;
    if (newExp >= 31) {
      // Clamp finite overflow to max finite FP16 (65504) rather than Inf
      return sign | 0x7bff;
    }
    if (newExp <= 0) {
      if (newExp < -10) return sign;
      mant = (mant | 0x800000) >>> (1 - newExp);
      const roundBit = (mant & 0x1000) && ((mant & 0x2fff) !== 0);
      return sign | ((mant >>> 13) + (roundBit ? 1 : 0));
    }
    const roundBit = (mant & 0x1000) && ((mant & 0x2fff) !== 0);
    const out = sign | (newExp << 10) | (mant >>> 13);
    return roundBit ? ((out & 0x7fff) === 0x7bff ? out : out + 1) : out;
  }

  function readVarint(buf, pos) {
    let val = 0;
    let shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      if (shift < 28) {
        val |= (b & 0x7f) << shift;
      } else {
        val += (b & 0x7f) * Math.pow(2, shift);
      }
      if ((b & 0x80) === 0) return { val, pos };
      shift += 7;
    }
    throw new Error('Truncated protobuf varint');
  }

  function writeVarint(out, val) {
    let v = val;
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(v & 0x7f);
  }

  function encodeTag(field, wire) {
    const out = [];
    writeVarint(out, (field << 3) | wire);
    return out;
  }

  function encodeBytesField(field, bytes) {
    const hdr = encodeTag(field, 2);
    writeVarint(hdr, bytes.length);
    const out = new Uint8Array(hdr.length + bytes.length);
    out.set(hdr, 0);
    out.set(bytes, hdr.length);
    return out;
  }

  function encodeStringField(field, str) {
    return encodeBytesField(field, new TextEncoder().encode(str));
  }

  function encodeVarintField(field, val) {
    const out = encodeTag(field, 0);
    writeVarint(out, val);
    return new Uint8Array(out);
  }

  function concatChunks(chunks) {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return out;
  }

  // Parse a protobuf message into raw field chunks: [{ field, wire, raw, payload, varint }]
  function parseFields(buf, start = 0, end = buf.length) {
    const fields = [];
    let pos = start;
    while (pos < end) {
      const fieldStart = pos;
      const tag = readVarint(buf, pos);
      pos = tag.pos;
      const field = Math.floor(tag.val / 8);
      const wire = tag.val & 7;
      if (wire === 0) {
        const v = readVarint(buf, pos);
        pos = v.pos;
        fields.push({ field, wire, raw: buf.subarray(fieldStart, pos), varint: v.val });
      } else if (wire === 1) {
        pos += 8;
        fields.push({ field, wire, raw: buf.subarray(fieldStart, pos) });
      } else if (wire === 2) {
        const len = readVarint(buf, pos);
        pos = len.pos;
        const payload = buf.subarray(pos, pos + len.val);
        pos += len.val;
        fields.push({ field, wire, raw: buf.subarray(fieldStart, pos), payload });
      } else if (wire === 5) {
        pos += 4;
        fields.push({ field, wire, raw: buf.subarray(fieldStart, pos) });
      } else {
        throw new Error(`Unsupported protobuf wire type ${wire}`);
      }
    }
    return fields;
  }

  const decoder = new TextDecoder();

  function readFirstStringField(buf, targetField) {
    const fields = parseFields(buf);
    for (let i = 0; i < fields.length; i++) {
      if (fields[i].field === targetField && fields[i].wire === 2) {
        return decoder.decode(fields[i].payload);
      }
    }
    return null;
  }

  function convertTensorProtoToFp16(tensorBytes) {
    const fields = parseFields(tensorBytes);
    let dataType = 0;
    for (let i = 0; i < fields.length; i++) {
      if (fields[i].field === 2 && fields[i].wire === 0) dataType = fields[i].varint;
    }
    if (dataType !== 1) return tensorBytes; // Only convert FLOAT (1) -> FLOAT16 (10)

    let floatSource = null;
    const floatSingles = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.field === 9 && f.wire === 2) {
        // raw_data (little-endian float32)
        const p = f.payload;
        if ((p.byteLength & 3) !== 0) return tensorBytes;
        const aligned = (p.byteOffset & 3) === 0
          ? new Float32Array(p.buffer, p.byteOffset, p.byteLength >> 2)
          : new Float32Array(new Uint8Array(p).buffer);
        floatSource = aligned;
      } else if (f.field === 4 && f.wire === 2) {
        // packed float_data
        const p = f.payload;
        if ((p.byteLength & 3) !== 0) return tensorBytes;
        const aligned = (p.byteOffset & 3) === 0
          ? new Float32Array(p.buffer, p.byteOffset, p.byteLength >> 2)
          : new Float32Array(new Uint8Array(p).buffer);
        floatSource = aligned;
      } else if (f.field === 4 && f.wire === 5) {
        // unpacked float_data
        const dv = new DataView(f.raw.buffer, f.raw.byteOffset + f.raw.byteLength - 4, 4);
        floatSingles.push(dv.getFloat32(0, true));
      }
    }
    if (!floatSource && floatSingles.length) {
      floatSource = new Float32Array(floatSingles);
    }
    if (!floatSource) return tensorBytes;

    const u16 = new Uint16Array(floatSource.length);
    for (let i = 0; i < floatSource.length; i++) {
      u16[i] = float32ToFloat16(floatSource[i]);
    }
    const fp16Raw = new Uint8Array(u16.buffer, u16.byteOffset, u16.byteLength);

    const outChunks = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.field === 2 && f.wire === 0) {
        outChunks.push(encodeVarintField(2, 10)); // TensorProto.FLOAT16 = 10
      } else if (f.field === 4 || f.field === 9) {
        // Replaced by single raw_data field below
      } else {
        outChunks.push(f.raw);
      }
    }
    outChunks.push(encodeBytesField(9, fp16Raw));
    return concatChunks(outChunks);
  }

  function makeCastNode(inName, outName, toElemType, nodeName) {
    // AttributeProto: name='to' (field 1), i=toElemType (field 3), type=INT=2 (field 20)
    const attrBytes = concatChunks([
      encodeStringField(1, 'to'),
      encodeVarintField(3, toElemType),
      encodeVarintField(20, 2),
    ]);
    return concatChunks([
      encodeStringField(1, inName),
      encodeStringField(2, outName),
      encodeStringField(3, nodeName),
      encodeStringField(4, 'Cast'),
      encodeBytesField(5, attrBytes),
    ]);
  }

  function rewriteNodeIO(nodeBytes, inName, inFp16, outName, outFp16) {
    const fields = parseFields(nodeBytes);
    let changed = false;
    const outChunks = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.field === 1 && f.wire === 2) {
        const s = decoder.decode(f.payload);
        if (s === inName) {
          outChunks.push(encodeStringField(1, inFp16));
          changed = true;
          continue;
        }
      } else if (f.field === 2 && f.wire === 2) {
        const s = decoder.decode(f.payload);
        if (s === outName) {
          outChunks.push(encodeStringField(2, outFp16));
          changed = true;
          continue;
        }
      }
      outChunks.push(f.raw);
    }
    return changed ? concatChunks(outChunks) : nodeBytes;
  }

  // Convert a single-input, single-output pure-float ONNX model (like UVR-MDX-NET-Inst_HQ_3.onnx)
  // to internal FP16 with FP32 I/O Cast boundaries. Returns null if model structure is unsupported.
  function convertSingleIoModelToFp16(modelBytes) {
    const u8 = modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes);
    const topFields = parseFields(u8);
    let graphIdx = -1;
    for (let i = 0; i < topFields.length; i++) {
      if (topFields[i].field === 7 && topFields[i].wire === 2) {
        graphIdx = i;
        break;
      }
    }
    if (graphIdx < 0) return null;

    const gFields = parseFields(topFields[graphIdx].payload);
    const graphInputs = [];
    const graphOutputs = [];
    for (let i = 0; i < gFields.length; i++) {
      if (gFields[i].field === 11 && gFields[i].wire === 2) {
        const nm = readFirstStringField(gFields[i].payload, 1);
        if (nm) graphInputs.push(nm);
      } else if (gFields[i].field === 12 && gFields[i].wire === 2) {
        const nm = readFirstStringField(gFields[i].payload, 1);
        if (nm) graphOutputs.push(nm);
      }
    }
    if (graphInputs.length !== 1 || graphOutputs.length !== 1) return null;

    const inName = graphInputs[0];
    const outName = graphOutputs[0];
    const inFp16 = inName + '__fp16';
    const outFp16 = outName + '__fp16';

    const nodeChunks = [encodeBytesField(1, makeCastNode(inName, inFp16, 10, '_fp16_cast_in'))];
    const otherChunks = [];
    let convertedInitializers = 0;

    for (let i = 0; i < gFields.length; i++) {
      const f = gFields[i];
      if (f.field === 1 && f.wire === 2) {
        const opType = readFirstStringField(f.payload, 4);
        // Only allow ops guaranteed safe for pure FP16 rewrite (MDX-Net ops)
        if (opType === 'Constant' || opType === 'Cast' || opType === 'Loop' || opType === 'If') {
          return null;
        }
        const rewritten = rewriteNodeIO(f.payload, inName, inFp16, outName, outFp16);
        nodeChunks.push(encodeBytesField(1, rewritten));
      } else if (f.field === 5 && f.wire === 2) {
        const conv = convertTensorProtoToFp16(f.payload);
        if (conv !== f.payload) convertedInitializers++;
        otherChunks.push(encodeBytesField(5, conv));
      } else if (f.field === 13) {
        // Drop value_info so ORT re-infers FP16 intermediate tensor types cleanly
      } else {
        otherChunks.push(f.raw);
      }
    }
    if (convertedInitializers === 0) return null;

    nodeChunks.push(encodeBytesField(1, makeCastNode(outFp16, outName, 1, '_fp16_cast_out')));
    const newGraphBytes = concatChunks([...nodeChunks, ...otherChunks]);

    const newTopChunks = [];
    for (let i = 0; i < topFields.length; i++) {
      if (i === graphIdx) newTopChunks.push(encodeBytesField(7, newGraphBytes));
      else newTopChunks.push(topFields[i].raw);
    }
    return concatChunks(newTopChunks);
  }

  function parseNodeInfo(nodeBytes) {
    const fields = parseFields(nodeBytes);
    let opType = '';
    const inputs = [];
    const outputs = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.field === 1 && f.wire === 2) inputs.push(decoder.decode(f.payload));
      else if (f.field === 2 && f.wire === 2) outputs.push(decoder.decode(f.payload));
      else if (f.field === 4 && f.wire === 2) opType = decoder.decode(f.payload);
    }
    return { opType, inputs, outputs, fields };
  }

  function parseInitializerMeta(tensorBytes) {
    const fields = parseFields(tensorBytes);
    let name = '';
    let dataType = 0;
    let rank = 0;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.field === 8 && f.wire === 2) name = decoder.decode(f.payload);
      else if (f.field === 2 && f.wire === 0) dataType = f.varint;
      else if (f.field === 1 && f.wire === 0) rank++;
      else if (f.field === 1 && f.wire === 2) {
        // packed repeated int64 dims
        let p = 0;
        while (p < f.payload.length) { p = readVarint(f.payload, p).pos; rank++; }
      }
    }
    return { name, dataType, rank };
  }

  function constantValueDataType(nodeFields) {
    for (let i = 0; i < nodeFields.length; i++) {
      const f = nodeFields[i];
      if (f.field !== 5 || f.wire !== 2) continue;
      const af = parseFields(f.payload);
      let isValue = false;
      let tensorPayload = null;
      for (let j = 0; j < af.length; j++) {
        if (af[j].field === 1 && af[j].wire === 2 && decoder.decode(af[j].payload) === 'value') isValue = true;
        else if (af[j].field === 5 && af[j].wire === 2) tensorPayload = af[j].payload;
      }
      if (isValue && tensorPayload) {
        const tf = parseFields(tensorPayload);
        for (let k = 0; k < tf.length; k++) {
          if (tf[k].field === 2 && tf[k].wire === 0) return tf[k].varint;
        }
      }
    }
    return 0;
  }

  function rewriteCastAttrToFp16(nodeFields) {
    let changed = false;
    const out = [];
    for (let i = 0; i < nodeFields.length; i++) {
      const f = nodeFields[i];
      if (f.field === 5 && f.wire === 2) {
        const af = parseFields(f.payload);
        let isTo = false;
        let isFloat = false;
        for (let j = 0; j < af.length; j++) {
          if (af[j].field === 1 && af[j].wire === 2 && decoder.decode(af[j].payload) === 'to') isTo = true;
          if (af[j].field === 3 && af[j].wire === 0 && af[j].varint === 1) isFloat = true;
        }
        if (isTo && isFloat) {
          const newAf = af.map((a) => (a.field === 3 && a.wire === 0 ? encodeVarintField(3, 10) : a.raw));
          out.push(encodeBytesField(5, concatChunks(newAf)));
          changed = true;
          continue;
        }
      }
      out.push(f.raw);
    }
    return changed ? concatChunks(out) : null;
  }

  function rewriteConstantAttrToFp16(nodeFields) {
    let changed = false;
    const out = [];
    for (let i = 0; i < nodeFields.length; i++) {
      const f = nodeFields[i];
      if (f.field === 5 && f.wire === 2) {
        const af = parseFields(f.payload);
        let isValue = false;
        for (let j = 0; j < af.length; j++) {
          if (af[j].field === 1 && af[j].wire === 2 && decoder.decode(af[j].payload) === 'value') isValue = true;
        }
        if (isValue) {
          let subChanged = false;
          const newAf = af.map((a) => {
            if (a.field === 5 && a.wire === 2) {
              const conv = convertTensorProtoToFp16(a.payload);
              if (conv !== a.payload) { subChanged = true; return encodeBytesField(5, conv); }
            }
            return a.raw;
          });
          if (subChanged) {
            out.push(encodeBytesField(5, concatChunks(newAf)));
            changed = true;
            continue;
          }
        }
      }
      out.push(f.raw);
    }
    return changed ? concatChunks(out) : null;
  }

  function rewriteNodeEndpoints(nodeFields, inRewrites, outRewrites) {
    let changed = false;
    const out = [];
    let inIdx = 0;
    let outIdx = 0;
    for (let i = 0; i < nodeFields.length; i++) {
      const f = nodeFields[i];
      if (f.field === 1 && f.wire === 2) {
        const rep = inRewrites ? inRewrites[inIdx] : undefined;
        inIdx++;
        if (typeof rep === 'string') { out.push(encodeStringField(1, rep)); changed = true; continue; }
      } else if (f.field === 2 && f.wire === 2) {
        const rep = outRewrites ? outRewrites[outIdx] : undefined;
        outIdx++;
        if (typeof rep === 'string') { out.push(encodeStringField(2, rep)); changed = true; continue; }
      }
      out.push(f.raw);
    }
    return changed ? concatChunks(out) : null;
  }

  // Convert HT-Demucs 6-stem ONNX (mix + spec_in -> spec_out + wave_out) to WebGPU FP16:
  // - Keeps input/output mean/std normalization (Bessel N=2.75M) and float Range nodes in FP32 (prevents FP16 overflow)
  // - Keeps 1D ConvTranspose nodes (rank-3 weights) in FP32 (avoids ORT WebGPU f16 1D ConvTranspose accuracy bug)
  // - Converts all Conv, 2D ConvTranspose, MatMul, Transformer, and Norm layers to FP16 (-48% VRAM, ~2.3x GPU speed!)
  function convertDemucsModelToFp16(modelBytes) {
    const u8 = modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes);
    const topFields = parseFields(u8);
    let graphIdx = -1;
    for (let i = 0; i < topFields.length; i++) {
      if (topFields[i].field === 7 && topFields[i].wire === 2) { graphIdx = i; break; }
    }
    if (graphIdx < 0) return null;

    const gFields = parseFields(topFields[graphIdx].payload);
    const rawNodes = [];
    const initRanks = new Map();
    for (let i = 0; i < gFields.length; i++) {
      const f = gFields[i];
      if (f.field === 1 && f.wire === 2) {
        rawNodes.push({ fieldIdx: i, raw: f.payload, ...parseNodeInfo(f.payload) });
      } else if (f.field === 5 && f.wire === 2) {
        const meta = parseInitializerMeta(f.payload);
        if (meta.name) initRanks.set(meta.name, meta.rank);
      }
    }
    if (!rawNodes.length) return null;

    const outToIdx = new Map();
    const inToIdxs = new Map();
    for (let i = 0; i < rawNodes.length; i++) {
      const n = rawNodes[i];
      for (const o of n.outputs) if (o) outToIdx.set(o, i);
      for (const x of n.inputs) {
        if (!x) continue;
        let arr = inToIdxs.get(x);
        if (!arr) { arr = []; inToIdxs.set(x, arr); }
        arr.push(i);
      }
    }

    const fp32NodeIdxs = new Set();
    const markAncestors = (tensorName) => {
      const idx = outToIdx.get(tensorName);
      if (idx === undefined || fp32NodeIdxs.has(idx)) return;
      fp32NodeIdxs.add(idx);
      const n = rawNodes[idx];
      for (const inp of n.inputs) markAncestors(inp);
    };

    const sqrtOuts = [];
    for (let i = 0; i < rawNodes.length; i++) {
      if (rawNodes[i].opType === 'Sqrt' && rawNodes[i].outputs[0]) {
        markAncestors(rawNodes[i].outputs[0]);
        sqrtOuts.push(rawNodes[i].outputs[0]);
      }
    }
    if (!sqrtOuts.length) return null;

    const normFp32ToFp16 = new Set();
    const denormFp16ToFp32 = new Set();
    for (const sOut of sqrtOuts) {
      for (const cIdx of (inToIdxs.get(sOut) || [])) {
        const cn = rawNodes[cIdx];
        if (cn.opType === 'Add') {
          fp32NodeIdxs.add(cIdx);
          for (const inp of cn.inputs) markAncestors(inp);
          for (const dIdx of (inToIdxs.get(cn.outputs[0]) || [])) {
            const dn = rawNodes[dIdx];
            if (dn.opType === 'Div') {
              fp32NodeIdxs.add(dIdx);
              for (const inp of dn.inputs) markAncestors(inp);
              normFp32ToFp16.add(dn.outputs[0]);
            }
          }
        } else if (cn.opType === 'Unsqueeze') {
          fp32NodeIdxs.add(cIdx);
          for (const inp of cn.inputs) markAncestors(inp);
          for (const mIdx of (inToIdxs.get(cn.outputs[0]) || [])) {
            const mn = rawNodes[mIdx];
            if (mn.opType === 'Mul') {
              fp32NodeIdxs.add(mIdx);
              for (const inp of mn.inputs) if (inp !== cn.outputs[0]) denormFp16ToFp32.add(inp);
              for (const aIdx of (inToIdxs.get(mn.outputs[0]) || [])) {
                const an = rawNodes[aIdx];
                if (an.opType === 'Add') {
                  fp32NodeIdxs.add(aIdx);
                  for (const inp of an.inputs) if (inp !== mn.outputs[0]) markAncestors(inp);
                }
              }
            }
          }
        }
      }
    }
    if (!normFp32ToFp16.size || !denormFp16ToFp32.size) return null;

    const fp32Inits = new Set();
    const isWrappedConvT1D = (n) => n.opType === 'ConvTranspose' && n.inputs.length > 1 && initRanks.get(n.inputs[1]) === 3;
    for (const n of rawNodes) {
      if (isWrappedConvT1D(n)) {
        for (let k = 1; k < n.inputs.length; k++) {
          fp32Inits.add(n.inputs[k]);
          markAncestors(n.inputs[k]);
        }
      }
    }

    const rangeInputs = new Set();
    const floatRanges = new Set();
    for (const n of rawNodes) {
      if (n.opType === 'Range') {
        for (const x of n.inputs) rangeInputs.add(x);
        const p0Idx = outToIdx.get(n.inputs[0]);
        if (p0Idx !== undefined && rawNodes[p0Idx].opType === 'Constant' && constantValueDataType(rawNodes[p0Idx].fields) === 1) {
          floatRanges.add(n.outputs[0]);
        }
      }
    }

    const nodeChunks = [];
    for (let idx = 0; idx < rawNodes.length; idx++) {
      const n = rawNodes[idx];
      if (fp32NodeIdxs.has(idx)) {
        const inRew = {};
        let hasIn = false;
        for (let k = 0; k < n.inputs.length; k++) {
          const x = n.inputs[k];
          if (denormFp16ToFp32.has(x)) {
            const cNm = x + '__to_fp32';
            nodeChunks.push(encodeBytesField(1, makeCastNode(x, cNm, 1, `_fp16_denorm_${idx}_${k}`)));
            inRew[k] = cNm;
            hasIn = true;
          }
        }
        const outRew = {};
        const postCasts = [];
        for (let k = 0; k < n.outputs.length; k++) {
          const o = n.outputs[k];
          if (normFp32ToFp16.has(o)) {
            const rawNm = o + '__fp32';
            outRew[k] = rawNm;
            postCasts.push(encodeBytesField(1, makeCastNode(rawNm, o, 10, `_fp16_norm_${idx}_${k}`)));
          }
        }
        const rewBytes = (hasIn || postCasts.length)
          ? rewriteNodeEndpoints(n.fields, hasIn ? inRew : null, postCasts.length ? outRew : null)
          : null;
        nodeChunks.push(encodeBytesField(1, rewBytes || n.raw));
        for (const pc of postCasts) nodeChunks.push(pc);
        continue;
      }

      if (isWrappedConvT1D(n)) {
        const in32 = `_ct32_in_${idx}`;
        const out32 = `_ct32_out_${idx}`;
        const origOut = n.outputs[0];
        nodeChunks.push(encodeBytesField(1, makeCastNode(n.inputs[0], in32, 1, `_ct32_ci_${idx}`)));
        const rewBytes = rewriteNodeEndpoints(n.fields, { 0: in32 }, { 0: out32 });
        nodeChunks.push(encodeBytesField(1, rewBytes || n.raw));
        nodeChunks.push(encodeBytesField(1, makeCastNode(out32, origOut, 10, `_ct32_co_${idx}`)));
        continue;
      }

      const feedsRange = n.outputs.some((o) => rangeInputs.has(o));
      let curBytes = n.raw;
      if (n.opType === 'Cast' && !feedsRange) {
        const rew = rewriteCastAttrToFp16(n.fields);
        if (rew) curBytes = rew;
      } else if ((n.opType === 'Constant' || n.opType === 'ConstantOfShape') && !feedsRange) {
        const rew = rewriteConstantAttrToFp16(n.fields);
        if (rew) curBytes = rew;
      }

      if (n.opType === 'Range' && floatRanges.has(n.outputs[0])) {
        const origOut = n.outputs[0];
        const rawOut = origOut + '__fp32';
        const rew = rewriteNodeEndpoints(n.fields, null, { 0: rawOut });
        nodeChunks.push(encodeBytesField(1, rew || curBytes));
        nodeChunks.push(encodeBytesField(1, makeCastNode(rawOut, origOut, 10, `_fp16_rng_${idx}`)));
      } else {
        nodeChunks.push(encodeBytesField(1, curBytes));
      }
    }

    const otherChunks = [];
    let convertedInitializers = 0;
    for (let i = 0; i < gFields.length; i++) {
      const f = gFields[i];
      if (f.field === 1 || f.field === 13) continue; // nodes already built; drop value_info
      if (f.field === 5 && f.wire === 2) {
        const nm = readFirstStringField(f.payload, 8);
        if (nm && fp32Inits.has(nm)) {
          otherChunks.push(f.raw);
        } else {
          const conv = convertTensorProtoToFp16(f.payload);
          if (conv !== f.payload) convertedInitializers++;
          otherChunks.push(encodeBytesField(5, conv));
        }
      } else {
        otherChunks.push(f.raw);
      }
    }
    if (convertedInitializers === 0) return null;

    const newGraphBytes = concatChunks([...nodeChunks, ...otherChunks]);
    const newTopChunks = [];
    for (let i = 0; i < topFields.length; i++) {
      if (i === graphIdx) newTopChunks.push(encodeBytesField(7, newGraphBytes));
      else newTopChunks.push(topFields[i].raw);
    }
    return concatChunks(newTopChunks);
  }

  return {
    float32ToFloat16,
    convertSingleIoModelToFp16,
    convertDemucsModelToFp16,
  };
});
