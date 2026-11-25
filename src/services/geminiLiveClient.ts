import { executeBackendTool } from './toolHandlers';
import { getWebSocketUrl, isStaticHostingWithoutBackend } from './backendConfig';
import {
  detectOperationalCommand,
  formatBridgedToolAnnouncementPrompt,
  type DetectedOperationalCommand,
} from '../utils/operationalCommandRouter';
import type {
  ActiveBillPreview,
  ApprovalRequest,
  OperationalReportSnapshot,
  TxType,
} from '../types';

const WORKLET_CODE = `
class BolKhataPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._chunkSize = 1024;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const channel = input[0];
    const ratio = sampleRate / 16000;

    if (Math.abs(ratio - 1) < 0.01) {
      for (let i = 0; i < channel.length; i++) {
        const s = Math.max(-1, Math.min(1, channel[i]));
        this._buffer.push(s < 0 ? s * 0x8000 : s * 0x7fff);
      }
    } else {
      const outLen = Math.floor(channel.length / ratio);
      for (let i = 0; i < outLen; i++) {
        const idx = Math.min(channel.length - 1, Math.floor(i * ratio));
        const s = Math.max(-1, Math.min(1, channel[idx]));
        this._buffer.push(s < 0 ? s * 0x8000 : s * 0x7fff);
      }
    }

    while (this._buffer.length >= this._chunkSize) {
      const slice = this._buffer.splice(0, this._chunkSize);
      const int16 = new Int16Array(slice);
      this.port.postMessage(int16.buffer, [int16.buffer]);
    }
    return true;
  }
}
registerProcessor('bolkhata-pcm-processor', BolKhataPcmProcessor);
`;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export interface AudioInputOption {
  deviceId: string;
  label: string;
}

export async function listAudioInputDevices(): Promise<AudioInputOption[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput' && d.deviceId)
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Microphone ${idx + 1}`,
      }));
  } catch {
    return [];
  }
}

async function createAudioContextSafe(targetSampleRate: number): Promise<AudioContext | null> {
  try {
    const ctx = new AudioContext({ sampleRate: targetSampleRate });
    await ctx.resume();
    return ctx;
  } catch {
    try {
      const fallbackCtx = new AudioContext();
      await fallbackCtx.resume();
      return fallbackCtx;
    } catch {
      return null;
    }
  }
}

async function acquireMicrophoneStream(preferredDeviceId?: string): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      'Microphone capture is not supported in this browser context (requires HTTPS or localhost).'
    );
  }

  const attempts: MediaStreamConstraints[] = [];

  if (preferredDeviceId) {
    attempts.push({
      audio: {
        deviceId: { exact: preferredDeviceId },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    attempts.push({
      audio: { deviceId: { exact: preferredDeviceId } },
    });
  }

  attempts.push({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });

  attempts.push({ audio: true });

  let lastError: unknown = null;

  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new Error(
          'Microphone permission was denied. Allow mic access in your browser site settings and retry.'
        );
      }
    }
  }

  // Enumerate all available audio inputs and try each specific device in case the default device was removed or stale
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devices
      .filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== preferredDeviceId)
      .sort((a, b) => {
        const aDefault = a.deviceId === 'default' || a.deviceId === 'communications' ? 1 : 0;
        const bDefault = b.deviceId === 'default' || b.deviceId === 'communications' ? 1 : 0;
        return aDefault - bDefault;
      });

    for (const dev of audioInputs) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: { exact: dev.deviceId } },
        });
      } catch (err) {
        lastError = err;
      }
    }
  } catch {
    // ignore enumerateDevices failure
  }

  const rawMsg = lastError instanceof Error ? lastError.message : String(lastError || '');
  if (rawMsg.toLowerCase().includes('device was removed') || rawMsg.toLowerCase().includes('not found')) {
    throw new Error(
      'Microphone unavailable ("Device was removed"). Reconnect your mic/headset or use Text + Voice Output mode below.'
    );
  }
  throw new Error(
    rawMsg || 'No working microphone device was detected. You can still use Text + Voice Output mode.'
  );
}

export interface GeminiLiveClientCallbacks {
  onSessionReady: () => void;
  onSessionClosed: () => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onTurnComplete: () => void;
  onInterrupted: () => void;
  onLatencySample: (ms: number) => void;
  onMicLevel: (rms: number) => void;
  onAgentSpeakingChange: (speaking: boolean) => void;
  onBillPreview?: (bill: ActiveBillPreview) => void;
  onOperationalReport?: (report: OperationalReportSnapshot) => void;
  onBackendCapabilitiesChange?: (hasFullOps: boolean) => void;
  onError: (message: string) => void;
}

/**
 * Production WebSocket Audio Streaming & Barge-In Engine.
 * Streams 16kHz PCM mic capture over secure server-bridged /ws/live WebSocket
 * (keeping GEMINI_API_KEY strictly on backend), plays 24kHz PCM responses gaplessly,
 * and handles instant mid-sentence barge-in interruption + live Firestore tool calls.
 */
export class GeminiLiveClient {
  private ws: WebSocket | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private rafLevelId = 0;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private turnT0: number | null = null;
  private lastVoiceActiveMs = 0;
  private wasUserSpeaking = false;
  private muted = false;
  private noiseGateEnabled = true;
  private currentRms = 0;
  private ownerId = '';
  private sessionId = '';
  private knownCustomerNames: string[] = [];
  private backendCapabilities = new Set<string>();
  private spokenTurnBuffer = '';
  private spokenBridgeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBridgedText = '';
  private lastBridgedAt = 0;
  private callbacks: GeminiLiveClientCallbacks;

  constructor(callbacks: GeminiLiveClientCallbacks) {
    this.callbacks = callbacks;
  }

  setMuted(val: boolean): void {
    this.muted = val;
    if (val) {
      this.callbacks.onMicLevel(0);
    }
  }

  setNoiseGateEnabled(val: boolean): void {
    this.noiseGateEnabled = val;
  }

  setKnownCustomerNames(names: string[]): void {
    this.knownCustomerNames = names;
  }

  private hasBackendCapability(toolName: string): boolean {
    return this.backendCapabilities.has(toolName);
  }

  private hasFullOperationalTools(): boolean {
    return (
      this.backendCapabilities.has('get_sales_and_orders_report') &&
      this.backendCapabilities.has('manage_delivery_status') &&
      this.backendCapabilities.has('register_customer_complaint') &&
      this.backendCapabilities.has('create_receipt_and_notify_store')
    );
  }

  async connect(
    ownerId: string,
    sessionId: string,
    catalogContext: string,
    options?: { textOnly?: boolean; deviceId?: string }
  ): Promise<void> {
    this.ownerId = ownerId;
    this.sessionId = sessionId;

    if (isStaticHostingWithoutBackend()) {
      throw new Error(
        `Live voice WebSocket (/ws/live) is not hosted on ${window.location.hostname}. Enter your Express/Cloud Run backend URL below (or set VITE_API_BASE_URL) to connect.`
      );
    }

    const textOnly = Boolean(options?.textOnly);

    const outputCtx = await createAudioContextSafe(24000);
    this.outputCtx = outputCtx;
    this.nextStartTime = outputCtx ? outputCtx.currentTime : 0;

    if (!textOnly) {
      let stream: MediaStream;
      try {
        stream = await acquireMicrophoneStream(options?.deviceId);
      } catch (micErr) {
        if (outputCtx) {
          outputCtx.close().catch(() => {});
          this.outputCtx = null;
        }
        throw micErr;
      }
      this.stream = stream;

      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.onended = () => {
          this.muted = true;
          this.callbacks.onMicLevel(0);
          this.callbacks.onError(
            'Active microphone was disconnected. Session stays open in Text + Voice Output mode.'
          );
        };
      }

      const inputCtx = await createAudioContextSafe(16000);
      if (!inputCtx) {
        for (const t of stream.getTracks()) t.stop();
        this.stream = null;
        throw new Error(
          'Audio input context unavailable ("Device was removed"). Use Text + Voice Output mode.'
        );
      }
      this.inputCtx = inputCtx;

      const blobUrl = URL.createObjectURL(
        new Blob([WORKLET_CODE], { type: 'application/javascript' })
      );
      await inputCtx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const source = inputCtx.createMediaStreamSource(stream);
      const analyser = inputCtx.createAnalyser();
      analyser.fftSize = 256;
      this.analyser = analyser;

      const workletNode = new AudioWorkletNode(inputCtx, 'bolkhata-pcm-processor');
      this.workletNode = workletNode;

      const silentGain = inputCtx.createGain();
      silentGain.gain.value = 0;

      source.connect(analyser);
      analyser.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(inputCtx.destination);

      workletNode.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
        if (this.muted || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        // In Noisy Counter Mode, suppress low-level ambient shop noise outside speech + 550ms hangover
        const now = performance.now();
        if (
          this.noiseGateEnabled &&
          this.currentRms < 0.024 &&
          now - this.lastVoiceActiveMs > 550
        ) {
          return;
        }
        this.ws.send(
          JSON.stringify({
            type: 'audio',
            data: arrayBufferToBase64(e.data),
          })
        );
      };

      const freqData = new Uint8Array(analyser.frequencyBinCount);
      const tickLevel = () => {
        if (!this.analyser) return;
        this.analyser.getByteTimeDomainData(freqData);
        let sum = 0;
        for (let i = 0; i < freqData.length; i++) {
          const v = (freqData[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / freqData.length);
        this.currentRms = rms;
        this.callbacks.onMicLevel(this.muted ? 0 : rms);

        const now = performance.now();
        const vadThreshold = this.noiseGateEnabled ? 0.052 : 0.036;
        if (!this.muted && rms > vadThreshold) {
          this.wasUserSpeaking = true;
          this.lastVoiceActiveMs = now;
        } else if (this.wasUserSpeaking && now - this.lastVoiceActiveMs > 380) {
          this.wasUserSpeaking = false;
          this.turnT0 = now;
        }

        this.rafLevelId = requestAnimationFrame(tickLevel);
      };
      this.rafLevelId = requestAnimationFrame(tickLevel);
    }

    if (isStaticHostingWithoutBackend()) {
      this.disconnect();
      throw new Error(
        `Live voice WebSocket (/ws/live) is not hosted on ${window.location.hostname}. Enter your Cloud Run backend URL below (or set VITE_API_BASE_URL) to stream live audio.`
      );
    }

    const wsUrl = getWebSocketUrl('/ws/live');
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'start_session',
          catalogContext,
        })
      );
    };

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data as string) as {
        type: string;
        data?: string;
        text?: string;
        id?: string;
        name?: string;
        args?: Record<string, unknown>;
        capabilities?: string[];
        message?: string;
      };

      if (msg.type === 'session_ready') {
        this.backendCapabilities = new Set(
          Array.isArray(msg.capabilities) ? msg.capabilities : []
        );
        this.callbacks.onBackendCapabilitiesChange?.(this.hasFullOperationalTools());
        this.callbacks.onSessionReady();
      } else if (msg.type === 'audio' && msg.data) {
        this.scheduleOutputAudio(msg.data);
      } else if (msg.type === 'interrupted') {
        this.flushPlayback();
        this.callbacks.onInterrupted();
      } else if (msg.type === 'input_transcript' && msg.text) {
        this.callbacks.onInputTranscript(msg.text);
        if (!this.hasFullOperationalTools()) {
          this.spokenTurnBuffer = `${this.spokenTurnBuffer} ${msg.text}`.trim();
          this.scheduleSpokenOperationalBridge();
        }
      } else if (msg.type === 'output_transcript' && msg.text) {
        this.callbacks.onOutputTranscript(msg.text);
      } else if (msg.type === 'turn_complete') {
        if (!this.hasFullOperationalTools() && this.spokenTurnBuffer) {
          void this.tryRunSpokenOperationalBridge();
        }
        this.callbacks.onTurnComplete();
      } else if (msg.type === 'tool_call' && msg.id && msg.name) {
        void this.dispatchToolCall(msg.id, msg.name, msg.args || {});
      } else if (msg.type === 'error') {
        this.callbacks.onError(msg.message || 'Live voice connection error');
      } else if (msg.type === 'session_closed') {
        this.callbacks.onSessionClosed();
      }
    };

    ws.onerror = () => {
      this.callbacks.onError(
        `WebSocket connection to ${wsUrl} failed. Verify your Express/Cloud Run backend URL and try again.`
      );
      this.disconnect();
    };

    ws.onclose = () => {
      this.callbacks.onSessionClosed();
    };
  }

  private lastLookupCustomer: { id: string; name: string } | null = null;
  private lastLookupItem: { sku: string; name: string; unit: string } | null = null;

  private async dispatchToolCall(
    id: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<void> {
    if (!this.ownerId || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const enrichedArgs: Record<string, unknown> =
      name === 'register_customer_complaint' && this.lastLookupCustomer?.name
        ? { ...args, _fallback_customer_name: this.lastLookupCustomer.name }
        : args;

    const response = await executeBackendTool(
      this.ownerId,
      this.sessionId,
      name,
      enrichedArgs
    );

    if (name === 'lookup_customer_and_stock') {
      const fc = response.found_customer as { customer_id?: string; name?: string } | null;
      const fi = response.found_item as { sku?: string; name?: string; unit?: string } | null;
      if (fc?.customer_id && fc?.name) {
        this.lastLookupCustomer = { id: fc.customer_id, name: fc.name };
      }
      if (fi?.sku && fi?.name) {
        this.lastLookupItem = { sku: fi.sku, name: fi.name, unit: fi.unit || 'units' };
      }
    } else if (name === 'get_sales_and_orders_report' && this.callbacks.onOperationalReport) {
      if (typeof response.period_label === 'string') {
        this.callbacks.onOperationalReport(response as unknown as OperationalReportSnapshot);
      }
    } else if (name === 'check_business_policy' && this.callbacks.onBillPreview) {
      const totalAmount = Number(args.total_amount ?? 0);
      if (totalAmount > 0 && this.lastLookupCustomer) {
        this.callbacks.onBillPreview({
          customerId: String(args.customer_id || this.lastLookupCustomer.id),
          customerName: this.lastLookupCustomer.name,
          itemName: this.lastLookupItem?.name || String(args.item_sku || 'Wholesale Order'),
          qty: Number(args.qty ?? 0),
          unit: this.lastLookupItem?.unit || 'units',
          totalAmount,
          txType: String(args.tx_type || 'UDHAAR').toUpperCase() as TxType,
          status: response.requires_human_approval ? 'PENDING_APPROVAL' : 'READBACK',
          updatedAt: Date.now(),
        });
      }
    } else if (name === 'request_human_approval' && this.callbacks.onBillPreview) {
      this.callbacks.onBillPreview({
        customerId: String(args.customer_id || ''),
        customerName: String(args.customer_name || 'Customer'),
        itemName: String(args.item_name || 'Wholesale Order'),
        qty: Number(args.qty ?? 0),
        unit: String(args.unit || 'units'),
        totalAmount: Number(args.total_amount ?? 0),
        txType: String(args.tx_type || 'UDHAAR').toUpperCase() as TxType,
        status: 'PENDING_APPROVAL',
        updatedAt: Date.now(),
      });
    } else if (
      name === 'execute_ledger_and_inventory_tx' &&
      response.executed &&
      this.callbacks.onBillPreview
    ) {
      this.callbacks.onBillPreview({
        customerId: String(args.customer_id || ''),
        customerName: String(response.customer_name || this.lastLookupCustomer?.name || 'Customer'),
        itemName: String(response.item_name || 'Wholesale Order'),
        qty: Number(response.qty ?? 0),
        unit: String(response.unit || 'units'),
        totalAmount: Number(args.total_amount ?? 0),
        txType: String(args.tx_type || 'UDHAAR').toUpperCase() as TxType,
        status: 'CONFIRMED',
        updatedAt: Date.now(),
      });
    }

    this.turnT0 = performance.now();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'tool_result',
          id,
          name,
          response,
        })
      );
    }
  }

  private scheduleOutputAudio(base64Pcm: string): void {
    const ctx = this.outputCtx;
    if (!ctx) return;

    if (this.turnT0 !== null) {
      const elapsed = Math.round(performance.now() - this.turnT0);
      if (elapsed > 30 && elapsed < 15000) {
        this.callbacks.onLatencySample(elapsed);
      }
      this.turnT0 = null;
    }

    const int16 = base64ToInt16(base64Pcm);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768;
    }

    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.copyToChannel(float32, 0);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.015, this.nextStartTime);
    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0) {
        this.callbacks.onAgentSpeakingChange(false);
      }
    };
    src.start(startAt);
    this.nextStartTime = startAt + buffer.duration;
    this.callbacks.onAgentSpeakingChange(true);
  }

  flushPlayback(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore already stopped
      }
    }
    this.activeSources.clear();
    if (this.outputCtx) {
      this.nextStartTime = this.outputCtx.currentTime;
    } else {
      this.nextStartTime = 0;
    }
    this.callbacks.onAgentSpeakingChange(false);
  }

  private scheduleSpokenOperationalBridge(): void {
    if (this.spokenBridgeTimer) {
      clearTimeout(this.spokenBridgeTimer);
    }
    this.spokenBridgeTimer = setTimeout(() => {
      this.spokenBridgeTimer = null;
      void this.tryRunSpokenOperationalBridge();
    }, 650);
  }

  private async tryRunSpokenOperationalBridge(): Promise<void> {
    const utterance = this.spokenTurnBuffer.trim();
    this.spokenTurnBuffer = '';
    if (!utterance || !this.ownerId || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const detected = detectOperationalCommand(
      utterance,
      this.knownCustomerNames,
      this.lastLookupCustomer?.name
    );
    if (!detected || this.hasBackendCapability(detected.toolName)) {
      return;
    }

    const now = Date.now();
    if (
      utterance.toLowerCase() === this.lastBridgedText &&
      now - this.lastBridgedAt < 4000
    ) {
      return;
    }
    this.lastBridgedText = utterance.toLowerCase();
    this.lastBridgedAt = now;

    this.flushPlayback();
    await this.executeBridgedCommand(detected, utterance);
  }

  private async executeBridgedCommand(
    detected: DetectedOperationalCommand,
    originalCommand: string
  ): Promise<void> {
    if (!this.ownerId || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const enrichedArgs: Record<string, unknown> =
      detected.toolName === 'register_customer_complaint' && this.lastLookupCustomer?.name
        ? { ...detected.args, _fallback_customer_name: this.lastLookupCustomer.name }
        : detected.args;

    const response = await executeBackendTool(
      this.ownerId,
      this.sessionId,
      detected.toolName,
      enrichedArgs
    );

    if (
      detected.toolName === 'get_sales_and_orders_report' &&
      this.callbacks.onOperationalReport &&
      typeof response.period_label === 'string'
    ) {
      this.callbacks.onOperationalReport(response as unknown as OperationalReportSnapshot);
    }

    const announcementPrompt = formatBridgedToolAnnouncementPrompt(
      detected.toolName,
      originalCommand,
      response
    );

    this.turnT0 = performance.now();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'text_turn', text: announcementPrompt }));
    }
  }

  sendTextTurn(text: string): void {
    const cleaned = text.trim();
    if (!cleaned || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const detected = detectOperationalCommand(
      cleaned,
      this.knownCustomerNames,
      this.lastLookupCustomer?.name
    );
    if (detected && !this.hasBackendCapability(detected.toolName)) {
      void this.executeBridgedCommand(detected, cleaned);
      return;
    }

    this.turnT0 = performance.now();
    this.ws.send(JSON.stringify({ type: 'text_turn', text: cleaned }));
  }

  notifyHitlResolution(
    approval: ApprovalRequest,
    status: 'APPROVED' | 'REJECTED',
    restockPo?: string
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.turnT0 = performance.now();
    this.ws.send(
      JSON.stringify({
        type: 'hitl_resolution',
        approval: {
          approval_id: approval.approval_id,
          customer_name: approval.customer_name,
          item_name: approval.item_name,
          unit: approval.unit,
          qty: approval.qty,
          total_amount: approval.total_amount,
          status,
          restock_po: restockPo,
        },
      })
    );
  }

  disconnect(): void {
    if (this.spokenBridgeTimer) {
      clearTimeout(this.spokenBridgeTimer);
      this.spokenBridgeTimer = null;
    }
    this.spokenTurnBuffer = '';
    cancelAnimationFrame(this.rafLevelId);
    this.flushPlayback();

    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.inputCtx) {
      this.inputCtx.close().catch(() => {});
      this.inputCtx = null;
    }
    if (this.outputCtx) {
      this.outputCtx.close().catch(() => {});
      this.outputCtx = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.analyser = null;
    this.callbacks.onMicLevel(0);
  }
}
