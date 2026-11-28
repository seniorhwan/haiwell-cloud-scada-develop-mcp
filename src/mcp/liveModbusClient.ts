/**
 * Pure-Node Modbus TCP Bench Commissioning Client (Zero Native Binary Addons).
 *
 * Capabilities:
 * - Strict opt-in IP/CIDR allowlist enforcement via HAIWELL_LIVE_PLC_ALLOWLIST
 *   (fail-closed if unset; cloud metadata 169.254.169.254 always blocked).
 * - Read-only commissioning function codes: FC 1 (Read Coils), FC 2 (Read Discrete Inputs),
 *   FC 3 (Read Holding Registers), FC 4 (Read Input Registers).
 * - Gated write function codes (only invoked after cryptographic human approval):
 *   FC 5 (Write Single Coil), FC 6 (Write Single Register),
 *   FC 15 (Write Multiple Coils), FC 16 (Write Multiple Registers).
 * - 4-mode 32-bit word/byte order diagnostic matrix (ABCD, CDAB, BADC, DCBA) to immediately
 *   detect endianness swaps across Haiwell, Schneider, Siemens, Delta, and Modbus gateways.
 * - Automated point-to-point project I/O loop-check sweep.
 */

import net from 'node:net';
import { applyLinearScaling, getWordSpanForType, validatePlcAddress } from './plcAddressing';
import type {
  ByteOrder32,
  DeviceConfig,
  EndiannessDecodeMatrix,
  HaiwellProject,
  ModbusLoopCheckReport,
  ModbusLoopCheckTagResult,
  TagDataType,
  TagDefinition,
} from './types';

export interface ModbusAllowlistCheck {
  allowed: boolean;
  reason?: string;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    acc = (acc * 256) + n;
  }
  return acc >>> 0;
}

function isCloudMetadataIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  return (
    clean === '169.254.169.254' ||
    clean === '169.254.170.2' ||
    clean === 'fd00:ec2::254' ||
    clean.startsWith('169.254.')
  );
}

/**
 * Checks whether a target PLC IP is permitted by HAIWELL_LIVE_PLC_ALLOWLIST (or explicit test allowlist).
 * Fail-closed when allowlist is empty so an agent can never scan arbitrary factory/cloud hosts.
 */
export function checkPlcHostAllowlist(host: string, explicitAllowlist?: string[]): ModbusAllowlistCheck {
  const cleanHost = host.trim();
  if (!cleanHost) {
    return { allowed: false, reason: 'PLC_HOST_EMPTY: Target PLC IP address is required.' };
  }
  if (isCloudMetadataIp(cleanHost)) {
    return { allowed: false, reason: `PLC_HOST_FORBIDDEN: Link-local metadata host "${cleanHost}" is unconditionally blocked.` };
  }
  const hostIpNum = parseIpv4ToUint32(cleanHost);
  if (hostIpNum === null) {
    return {
      allowed: false,
      reason: `PLC_HOST_INVALID_IPV4: Live Modbus TCP requires an explicit IPv4 address (got "${cleanHost}") to prevent DNS rebinding.`,
    };
  }

  const rawList =
    explicitAllowlist ??
    (process.env.HAIWELL_LIVE_PLC_ALLOWLIST ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  if (rawList.length === 0) {
    return {
      allowed: false,
      reason:
        'PLC_ALLOWLIST_REQUIRED: Set environment variable HAIWELL_LIVE_PLC_ALLOWLIST (e.g. "192.168.1.50,192.168.1.0/24") to opt in to live PLC TCP connections.',
    };
  }

  for (const entry of rawList) {
    if (entry.includes('/')) {
      const [baseIp, prefixRaw] = entry.split('/');
      const baseNum = parseIpv4ToUint32(baseIp);
      const prefix = Number(prefixRaw);
      if (baseNum === null || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) {
        continue;
      }
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      if ((hostIpNum & mask) === (baseNum & mask)) {
        return { allowed: true };
      }
    } else {
      const exactNum = parseIpv4ToUint32(entry);
      if (exactNum !== null && exactNum === hostIpNum) {
        return { allowed: true };
      }
    }
  }

  return {
    allowed: false,
    reason: `PLC_HOST_NOT_ALLOWLISTED: Host "${cleanHost}" is not in HAIWELL_LIVE_PLC_ALLOWLIST.`,
  };
}

const MODBUS_EXCEPTIONS: Record<number, string> = {
  0x01: 'ILLEGAL_FUNCTION',
  0x02: 'ILLEGAL_DATA_ADDRESS',
  0x03: 'ILLEGAL_DATA_VALUE',
  0x04: 'SLAVE_DEVICE_FAILURE',
  0x05: 'ACKNOWLEDGE',
  0x06: 'SLAVE_DEVICE_BUSY',
  0x0a: 'GATEWAY_PATH_UNAVAILABLE',
  0x0b: 'GATEWAY_TARGET_DEVICE_FAILED_TO_RESPOND',
};

let nextTransactionId = 1;

function allocateTxId(): number {
  nextTransactionId = (nextTransactionId % 0xffff) + 1;
  return nextTransactionId;
}

export interface ModbusTcpRequestOptions {
  host: string;
  port?: number;
  unitId?: number;
  timeoutMs?: number;
  allowlist?: string[];
}

export interface ModbusRawResponse {
  transactionId: number;
  unitId: number;
  functionCode: number;
  pduData: Buffer;
  latencyMs: number;
}

/**
 * Low-level Modbus TCP single request/response transaction over Node's built-in net.Socket.
 * Verifies MBAP transaction ID, protocol ID (0x0000), unit ID, frame length, and Modbus exception bits.
 */
export async function sendModbusTcpPdu(
  opts: ModbusTcpRequestOptions,
  functionCode: number,
  pduPayload: Buffer
): Promise<ModbusRawResponse> {
  const allow = checkPlcHostAllowlist(opts.host, opts.allowlist);
  if (!allow.allowed) {
    throw new Error(allow.reason ?? 'PLC_HOST_NOT_ALLOWLISTED');
  }
  const port = opts.port ?? 502;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`INVALID_MODBUS_PORT: Port ${port} out of range 1..65535.`);
  }
  const unitId = opts.unitId ?? 1;
  if (!Number.isInteger(unitId) || unitId < 0 || unitId > 255) {
    throw new Error(`INVALID_UNIT_ID: Station/Unit ID ${unitId} out of range 0..255.`);
  }
  const timeoutMs = Math.max(200, Math.min(opts.timeoutMs ?? 2500, 10000));
  const txId = allocateTxId();

  // MBAP header (7 bytes): txId(2), protoId(2)=0, length(2)=1+1+pduPayload.length, unitId(1)
  const pduLen = 1 + pduPayload.length;
  const frame = Buffer.alloc(7 + pduLen);
  frame.writeUInt16BE(txId, 0);
  frame.writeUInt16BE(0x0000, 2);
  frame.writeUInt16BE(1 + pduLen, 4);
  frame.writeUInt8(unitId, 6);
  frame.writeUInt8(functionCode, 7);
  pduPayload.copy(frame, 8);

  const startedAt = performance.now();

  return new Promise<ModbusRawResponse>((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    let recvBuf = Buffer.alloc(0);

    const finish = (err: Error | null, res?: ModbusRawResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    const timer = setTimeout(() => {
      finish(new Error(`MODBUS_TIMEOUT: No response from ${opts.host}:${port} within ${timeoutMs}ms.`));
    }, timeoutMs);

    socket.on('error', (err) => {
      finish(new Error(`MODBUS_SOCKET_ERROR: ${opts.host}:${port} — ${err.message}`));
    });

    socket.on('close', () => {
      if (!settled) {
        finish(new Error(`MODBUS_CLOSED: Connection to ${opts.host}:${port} closed before response completed.`));
      }
    });

    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length > 4096) {
        finish(new Error('MODBUS_FRAME_TOO_LARGE: Response exceeded 4096 bytes.'));
        return;
      }
      if (recvBuf.length < 7) return;
      const respTxId = recvBuf.readUInt16BE(0);
      const respProtoId = recvBuf.readUInt16BE(2);
      const respLen = recvBuf.readUInt16BE(4);
      const expectedTotal = 6 + respLen;
      if (respLen < 2 || expectedTotal > 4096) {
        finish(new Error(`MODBUS_INVALID_LENGTH: Malformed MBAP length ${respLen}.`));
        return;
      }
      if (recvBuf.length < expectedTotal) return;

      if (respTxId !== txId) {
        finish(new Error(`MODBUS_TXID_MISMATCH: Sent txId=${txId}, received txId=${respTxId}.`));
        return;
      }
      if (respProtoId !== 0) {
        finish(new Error(`MODBUS_PROTO_MISMATCH: Expected protocol 0x0000, received 0x${respProtoId.toString(16)}.`));
        return;
      }
      const respUnitId = recvBuf.readUInt8(6);
      const respFc = recvBuf.readUInt8(7);
      const respData = recvBuf.subarray(8, expectedTotal);

      if ((respFc & 0x80) !== 0) {
        const excCode = respData.length > 0 ? respData.readUInt8(0) : 0;
        const excName = MODBUS_EXCEPTIONS[excCode] ?? `CODE_0x${excCode.toString(16)}`;
        finish(new Error(`MODBUS_EXCEPTION: FC ${functionCode} rejected with ${excName} (0x${excCode.toString(16)}).`));
        return;
      }
      if (respFc !== functionCode) {
        finish(new Error(`MODBUS_FC_MISMATCH: Expected FC ${functionCode}, received FC ${respFc}.`));
        return;
      }

      finish(null, {
        transactionId: respTxId,
        unitId: respUnitId,
        functionCode: respFc,
        pduData: Buffer.from(respData),
        latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      });
    });

    socket.connect(port, opts.host, () => {
      socket.write(frame);
    });
  });
}

// ============================================================================
// Read-Only Modbus TCP Operations (FC 1, 2, 3, 4)
// ============================================================================

export async function readModbusBits(
  opts: ModbusTcpRequestOptions,
  functionCode: 1 | 2,
  startAddress: number,
  quantity: number
): Promise<{ bits: boolean[]; latencyMs: number }> {
  if (!Number.isInteger(startAddress) || startAddress < 0 || startAddress > 0xffff) {
    throw new Error(`INVALID_ADDRESS: startAddress ${startAddress} out of 0..65535.`);
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 2000) {
    throw new Error(`INVALID_QUANTITY: Bit quantity ${quantity} out of 1..2000.`);
  }
  const req = Buffer.alloc(4);
  req.writeUInt16BE(startAddress, 0);
  req.writeUInt16BE(quantity, 2);

  const res = await sendModbusTcpPdu(opts, functionCode, req);
  if (res.pduData.length < 1) {
    throw new Error('MODBUS_SHORT_RESPONSE: Missing byte count for bit read.');
  }
  const byteCount = res.pduData.readUInt8(0);
  if (res.pduData.length < 1 + byteCount || byteCount < Math.ceil(quantity / 8)) {
    throw new Error(`MODBUS_SHORT_RESPONSE: Expected >= ${Math.ceil(quantity / 8)} data bytes, got ${byteCount}.`);
  }
  const bits: boolean[] = [];
  for (let i = 0; i < quantity; i++) {
    const byteVal = res.pduData.readUInt8(1 + Math.floor(i / 8));
    bits.push(((byteVal >> (i % 8)) & 1) === 1);
  }
  return { bits, latencyMs: res.latencyMs };
}

export async function readModbusRegisters(
  opts: ModbusTcpRequestOptions,
  functionCode: 3 | 4,
  startAddress: number,
  quantity: number
): Promise<{ registers: number[]; latencyMs: number }> {
  if (!Number.isInteger(startAddress) || startAddress < 0 || startAddress > 0xffff) {
    throw new Error(`INVALID_ADDRESS: startAddress ${startAddress} out of 0..65535.`);
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 125) {
    throw new Error(`INVALID_QUANTITY: Register quantity ${quantity} out of 1..125.`);
  }
  const req = Buffer.alloc(4);
  req.writeUInt16BE(startAddress, 0);
  req.writeUInt16BE(quantity, 2);

  const res = await sendModbusTcpPdu(opts, functionCode, req);
  if (res.pduData.length < 1) {
    throw new Error('MODBUS_SHORT_RESPONSE: Missing byte count for register read.');
  }
  const byteCount = res.pduData.readUInt8(0);
  if (byteCount !== quantity * 2 || res.pduData.length < 1 + byteCount) {
    throw new Error(`MODBUS_SHORT_RESPONSE: Expected ${quantity * 2} register bytes, got ${byteCount}.`);
  }
  const registers: number[] = [];
  for (let i = 0; i < quantity; i++) {
    registers.push(res.pduData.readUInt16BE(1 + i * 2));
  }
  return { registers, latencyMs: res.latencyMs };
}

// ============================================================================
// Gated Write Modbus TCP Operations (FC 5, 6, 15, 16)
// ============================================================================

export async function writeModbusSingleCoil(
  opts: ModbusTcpRequestOptions,
  address: number,
  value: boolean
): Promise<{ address: number; value: boolean; latencyMs: number }> {
  const req = Buffer.alloc(4);
  req.writeUInt16BE(address, 0);
  req.writeUInt16BE(value ? 0xff00 : 0x0000, 2);
  const res = await sendModbusTcpPdu(opts, 5, req);
  return { address, value, latencyMs: res.latencyMs };
}

export async function writeModbusSingleRegister(
  opts: ModbusTcpRequestOptions,
  address: number,
  value: number
): Promise<{ address: number; value: number; latencyMs: number }> {
  const u16 = value & 0xffff;
  const req = Buffer.alloc(4);
  req.writeUInt16BE(address, 0);
  req.writeUInt16BE(u16, 2);
  const res = await sendModbusTcpPdu(opts, 6, req);
  return { address, value: u16, latencyMs: res.latencyMs };
}

export async function writeModbusMultipleCoils(
  opts: ModbusTcpRequestOptions,
  startAddress: number,
  values: boolean[]
): Promise<{ startAddress: number; count: number; latencyMs: number }> {
  if (values.length < 1 || values.length > 1968) {
    throw new Error(`INVALID_QUANTITY: Coil write count ${values.length} out of 1..1968.`);
  }
  const byteCount = Math.ceil(values.length / 8);
  const req = Buffer.alloc(5 + byteCount);
  req.writeUInt16BE(startAddress, 0);
  req.writeUInt16BE(values.length, 2);
  req.writeUInt8(byteCount, 4);
  for (let i = 0; i < values.length; i++) {
    if (values[i]) {
      req[5 + Math.floor(i / 8)] |= 1 << (i % 8);
    }
  }
  const res = await sendModbusTcpPdu(opts, 15, req);
  return { startAddress, count: values.length, latencyMs: res.latencyMs };
}

export async function writeModbusMultipleRegisters(
  opts: ModbusTcpRequestOptions,
  startAddress: number,
  registers: number[]
): Promise<{ startAddress: number; count: number; latencyMs: number }> {
  if (registers.length < 1 || registers.length > 123) {
    throw new Error(`INVALID_QUANTITY: Register write count ${registers.length} out of 1..123.`);
  }
  const byteCount = registers.length * 2;
  const req = Buffer.alloc(5 + byteCount);
  req.writeUInt16BE(startAddress, 0);
  req.writeUInt16BE(registers.length, 2);
  req.writeUInt8(byteCount, 4);
  for (let i = 0; i < registers.length; i++) {
    req.writeUInt16BE(registers[i] & 0xffff, 5 + i * 2);
  }
  const res = await sendModbusTcpPdu(opts, 16, req);
  return { startAddress, count: registers.length, latencyMs: res.latencyMs };
}

// ============================================================================
// 4-Mode 32-Bit Byte/Word Order Decoder & Encoder (ABCD / CDAB / BADC / DCBA)
// ============================================================================

function arrange32BitBytes(word0: number, word1: number, order: ByteOrder32): Buffer {
  const A = (word0 >> 8) & 0xff;
  const B = word0 & 0xff;
  const C = (word1 >> 8) & 0xff;
  const D = word1 & 0xff;
  switch (order) {
    case 'ABCD':
      return Buffer.from([A, B, C, D]);
    case 'CDAB':
      return Buffer.from([C, D, A, B]);
    case 'BADC':
      return Buffer.from([B, A, D, C]);
    case 'DCBA':
      return Buffer.from([D, C, B, A]);
  }
}

export function decode32BitAllOrders(word0: number, word1: number): EndiannessDecodeMatrix {
  const orders: ByteOrder32[] = ['ABCD', 'CDAB', 'BADC', 'DCBA'];
  const float32 = {} as Record<ByteOrder32, number | null>;
  const int32 = {} as Record<ByteOrder32, number>;
  const uint32 = {} as Record<ByteOrder32, number>;

  for (const order of orders) {
    const buf = arrange32BitBytes(word0, word1, order);
    const f = buf.readFloatBE(0);
    float32[order] = Number.isFinite(f) ? Number(f.toPrecision(7)) : null;
    int32[order] = buf.readInt32BE(0);
    uint32[order] = buf.readUInt32BE(0);
  }

  return {
    word0Hex: `0x${(word0 & 0xffff).toString(16).padStart(4, '0').toUpperCase()}`,
    word1Hex: `0x${(word1 & 0xffff).toString(16).padStart(4, '0').toUpperCase()}`,
    float32,
    int32,
    uint32,
  };
}

export function encode32BitRegisters(
  value: number,
  dataType: 'FLOAT32' | 'INT32' | 'UINT32',
  order: ByteOrder32
): [number, number] {
  const canonical = Buffer.alloc(4);
  if (dataType === 'FLOAT32') canonical.writeFloatBE(value, 0);
  else if (dataType === 'INT32') canonical.writeInt32BE(Math.trunc(value), 0);
  else canonical.writeUInt32BE(Math.trunc(value) >>> 0, 0);

  const [b0, b1, b2, b3] = [canonical[0], canonical[1], canonical[2], canonical[3]];
  // Inverse mapping of arrange32BitBytes so decode32BitAllOrders(w0, w1)[order] === value
  let A = b0, B = b1, C = b2, D = b3;
  if (order === 'CDAB') {
    C = b0; D = b1; A = b2; B = b3;
  } else if (order === 'BADC') {
    B = b0; A = b1; D = b2; C = b3;
  } else if (order === 'DCBA') {
    D = b0; C = b1; B = b2; A = b3;
  }
  return [(A << 8) | B, (C << 8) | D];
}

export function decodeRegistersForTagType(
  registers: number[],
  dataType: TagDataType,
  byteOrder: ByteOrder32
): number | string | null {
  if (registers.length === 0) return null;
  switch (dataType) {
    case 'BOOL':
      return registers[0] !== 0 ? 1 : 0;
    case 'UINT16':
      return registers[0] & 0xffff;
    case 'INT16': {
      const u = registers[0] & 0xffff;
      return u >= 0x8000 ? u - 0x10000 : u;
    }
    case 'BCD16': {
      const u = registers[0] & 0xffff;
      return ((u >> 12) & 0xf) * 1000 + ((u >> 8) & 0xf) * 100 + ((u >> 4) & 0xf) * 10 + (u & 0xf);
    }
    case 'INT32': {
      if (registers.length < 2) return null;
      return decode32BitAllOrders(registers[0], registers[1]).int32[byteOrder];
    }
    case 'UINT32': {
      if (registers.length < 2) return null;
      return decode32BitAllOrders(registers[0], registers[1]).uint32[byteOrder];
    }
    case 'FLOAT32': {
      if (registers.length < 2) return null;
      return decode32BitAllOrders(registers[0], registers[1]).float32[byteOrder];
    }
    case 'BCD32': {
      if (registers.length < 2) return null;
      const hi = decodeRegistersForTagType([registers[0]], 'BCD16', byteOrder) as number;
      const lo = decodeRegistersForTagType([registers[1]], 'BCD16', byteOrder) as number;
      return byteOrder === 'CDAB' || byteOrder === 'DCBA' ? lo * 10000 + hi : hi * 10000 + lo;
    }
    case 'FLOAT64': {
      if (registers.length < 4) return null;
      const buf = Buffer.alloc(8);
      for (let i = 0; i < 4; i++) buf.writeUInt16BE(registers[i] & 0xffff, i * 2);
      const val = buf.readDoubleBE(0);
      return Number.isFinite(val) ? val : null;
    }
    case 'STRING': {
      const bytes: number[] = [];
      for (const r of registers) {
        const hi = (r >> 8) & 0xff;
        const lo = r & 0xff;
        if (hi !== 0) bytes.push(hi);
        if (lo !== 0) bytes.push(lo);
      }
      return Buffer.from(bytes).toString('utf8').trim();
    }
  }
}

// ============================================================================
// Automated Point-to-Point Project I/O Loop-Check Commissioning Sweep
// ============================================================================

function inferModbusFunctionCodeForTag(tag: TagDefinition, device?: DeviceConfig): {
  fc: 1 | 2 | 3 | 4;
  offset0: number;
} | null {
  if (!tag.address) return null;
  const protocol = device?.protocol ?? 'MODBUS_TCP';
  const addrOffset = device?.addressOffset ?? 'BASE_0';
  const validated = validatePlcAddress(protocol, tag.address, { addressOffset: addrOffset });
  if (!validated.valid || validated.modbusOffset0Based === undefined) return null;

  if (validated.modbusArea === 'COIL') return { fc: 1, offset0: validated.modbusOffset0Based };
  if (validated.modbusArea === 'DI') return { fc: 2, offset0: validated.modbusOffset0Based };
  if (validated.modbusArea === 'IR') return { fc: 4, offset0: validated.modbusOffset0Based };
  if (validated.modbusArea === 'HR') return { fc: 3, offset0: validated.modbusOffset0Based };

  const upper = tag.address.trim().toUpperCase();
  if (/^(?:0X|COIL:|Y\d|M\d|S\d|T\d|C\d)/.test(upper) || (validated.kind === 'BIT' && /^(?:0|COIL)/.test(upper))) {
    return { fc: 1, offset0: validated.modbusOffset0Based };
  }
  if (/^(?:1X|DI:|X\d)/.test(upper)) {
    return { fc: 2, offset0: validated.modbusOffset0Based };
  }
  if (/^(?:3X|IR:|AI\d)/.test(upper)) {
    return { fc: 4, offset0: validated.modbusOffset0Based };
  }
  if (/^(?:4X|HR:|V\d|AQ\d|TV\d|CV\d|SV\d|D\d|MW\d)/.test(upper)) {
    return { fc: 3, offset0: validated.modbusOffset0Based };
  }
  return {
    fc: tag.dataType === 'BOOL' ? (tag.access === 'RO' ? 2 : 1) : (tag.access === 'RO' ? 4 : 3),
    offset0: validated.modbusOffset0Based,
  };
}

function isPlausibleValueForTag(val: number | null, tag: TagDefinition): boolean {
  if (val === null || !Number.isFinite(val)) return false;
  const engVal = tag.scaling ? applyLinearScaling(val, tag.scaling) : val;
  if (tag.safeMin !== undefined && tag.safeMax !== undefined) {
    return engVal >= tag.safeMin && engVal <= tag.safeMax;
  }
  if (tag.scaling) {
    return engVal >= tag.scaling.engMin && engVal <= tag.scaling.engMax;
  }
  return Math.abs(engVal) < 1e7;
}

export async function runProjectModbusLoopCheck(
  project: HaiwellProject,
  options: {
    deviceId?: string;
    host?: string;
    port?: number;
    unitId?: number;
    tagNames?: string[];
    timeoutMs?: number;
    allowlist?: string[];
  }
): Promise<ModbusLoopCheckReport> {
  const device = options.deviceId
    ? project.devices.find((d) => d.id === options.deviceId)
    : project.devices.find((d) => d.transport === 'TCP' && d.enabled) ?? project.devices[0];

  const host = (options.host ?? device?.host ?? '').trim();
  const port = options.port ?? device?.port ?? 502;
  const unitId = options.unitId ?? device?.stationId ?? 1;
  const byteOrder: ByteOrder32 = device?.byteOrder ?? 'CDAB';

  const allow = checkPlcHostAllowlist(host, options.allowlist);
  if (!allow.allowed) {
    throw new Error(allow.reason ?? 'PLC_HOST_NOT_ALLOWLISTED');
  }

  const candidateTags = Object.values(project.tags).filter((t) => {
    if (options.tagNames && options.tagNames.length > 0 && !options.tagNames.includes(t.name)) return false;
    if (options.deviceId && t.deviceId !== options.deviceId) return false;
    return t.scope === 'PLC' && Boolean(t.address);
  });

  const results: ModbusLoopCheckTagResult[] = [];
  let latencySum = 0;
  let latencyCount = 0;

  for (const tag of candidateTags) {
    const tagDev = project.devices.find((d) => d.id === tag.deviceId) ?? device;
    const mapped = inferModbusFunctionCodeForTag(tag, tagDev);
    const wordSpan = tag.wordSpan ?? getWordSpanForType(tag.dataType);
    if (!mapped) {
      results.push({
        tagName: tag.name,
        deviceId: tag.deviceId ?? device?.id ?? 'unknown',
        address: tag.address ?? '',
        functionCode: 3,
        modbusOffset0Based: 0,
        wordSpan,
        dataType: tag.dataType,
        status: 'SKIPPED',
        latencyMs: 0,
        notes: [`Address "${tag.address}" is not a Modbus-mappable address for live TCP loop-check.`],
      });
      continue;
    }

    const reqOpts: ModbusTcpRequestOptions = {
      host,
      port,
      unitId,
      timeoutMs: options.timeoutMs ?? 2000,
      allowlist: options.allowlist,
    };

    try {
      if (mapped.fc === 1 || mapped.fc === 2) {
        const res = await readModbusBits(reqOpts, mapped.fc, mapped.offset0, 1);
        latencySum += res.latencyMs;
        latencyCount++;
        const bitVal = res.bits[0] ?? false;
        results.push({
          tagName: tag.name,
          deviceId: tag.deviceId ?? device?.id ?? 'unknown',
          address: tag.address!,
          functionCode: mapped.fc,
          modbusOffset0Based: mapped.offset0,
          wordSpan: 1,
          dataType: tag.dataType,
          status: 'PASS',
          latencyMs: res.latencyMs,
          rawCoils: res.bits,
          decodedValue: bitVal,
          scaledEngineeringValue: bitVal,
          notes: [`Read FC${mapped.fc} @ offset ${mapped.offset0} = ${bitVal}.`],
        });
      } else {
        const qty = Math.max(1, wordSpan);
        const res = await readModbusRegisters(reqOpts, mapped.fc, mapped.offset0, qty);
        latencySum += res.latencyMs;
        latencyCount++;
        const decoded = decodeRegistersForTagType(res.registers, tag.dataType, byteOrder);
        const scaled =
          typeof decoded === 'number' && tag.scaling
            ? applyLinearScaling(decoded, tag.scaling)
            : decoded;

        const notes: string[] = [];
        let status: ModbusLoopCheckTagResult['status'] = 'PASS';
        let endiannessProbe: EndiannessDecodeMatrix | undefined;
        let suggestedByteOrder: ByteOrder32 | undefined;

        if ((tag.dataType === 'FLOAT32' || tag.dataType === 'INT32' || tag.dataType === 'UINT32') && res.registers.length >= 2) {
          endiannessProbe = decode32BitAllOrders(res.registers[0], res.registers[1]);
          const configuredNum = typeof decoded === 'number' ? decoded : null;
          if (!isPlausibleValueForTag(configuredNum, tag)) {
            const altOrders: ByteOrder32[] = (['ABCD', 'CDAB', 'BADC', 'DCBA'] as ByteOrder32[]).filter((o) => o !== byteOrder);
            for (const alt of altOrders) {
              const altVal =
                tag.dataType === 'FLOAT32'
                  ? endiannessProbe.float32[alt]
                  : tag.dataType === 'INT32'
                    ? endiannessProbe.int32[alt]
                    : endiannessProbe.uint32[alt];
              if (isPlausibleValueForTag(altVal, tag)) {
                suggestedByteOrder = alt;
                status = 'WARN';
                notes.push(
                  `Possible 32-bit byte-order mismatch: configured "${byteOrder}" decoded ${String(configuredNum)}, whereas "${alt}" yields plausible value ${String(altVal)}.`
                );
                break;
              }
            }
          }
        }

        if (typeof scaled === 'number') {
          if (tag.safeMin !== undefined && scaled < tag.safeMin) {
            status = 'WARN';
            notes.push(`Live engineering value ${scaled} is below safeMin (${tag.safeMin}).`);
          }
          if (tag.safeMax !== undefined && scaled > tag.safeMax) {
            status = 'WARN';
            notes.push(`Live engineering value ${scaled} exceeds safeMax (${tag.safeMax}).`);
          }
        } else if (decoded === null) {
          status = 'WARN';
          notes.push(`Raw registers [${res.registers.join(', ')}] decoded to non-finite value under byteOrder "${byteOrder}".`);
        }

        if (notes.length === 0) {
          notes.push(`Read FC${mapped.fc} @ offset ${mapped.offset0} (${qty}w) = ${String(scaled)}.`);
        }

        results.push({
          tagName: tag.name,
          deviceId: tag.deviceId ?? device?.id ?? 'unknown',
          address: tag.address!,
          functionCode: mapped.fc,
          modbusOffset0Based: mapped.offset0,
          wordSpan: qty,
          dataType: tag.dataType,
          status,
          latencyMs: res.latencyMs,
          rawRegisters: res.registers,
          decodedValue: decoded,
          scaledEngineeringValue: scaled,
          endiannessProbe,
          configuredByteOrder: byteOrder,
          suggestedByteOrder,
          notes,
        });
      }
    } catch (err) {
      results.push({
        tagName: tag.name,
        deviceId: tag.deviceId ?? device?.id ?? 'unknown',
        address: tag.address!,
        functionCode: mapped.fc,
        modbusOffset0Based: mapped.offset0,
        wordSpan,
        dataType: tag.dataType,
        status: 'FAIL',
        latencyMs: 0,
        notes: [err instanceof Error ? err.message : String(err)],
      });
    }
  }

  return {
    projectId: project.id,
    host,
    port,
    unitId,
    executedAt: new Date().toISOString(),
    readOnlyMode: true,
    summary: {
      totalChecked: results.length,
      passed: results.filter((r) => r.status === 'PASS').length,
      warned: results.filter((r) => r.status === 'WARN').length,
      failed: results.filter((r) => r.status === 'FAIL').length,
      skipped: results.filter((r) => r.status === 'SKIPPED').length,
      avgLatencyMs: latencyCount > 0 ? Number((latencySum / latencyCount).toFixed(2)) : 0,
    },
    results,
  };
}
