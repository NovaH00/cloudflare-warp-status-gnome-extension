/* warp.js
 *
 * Interaction with the Cloudflare WARP client (warp-cli) and formatting of
 * the status / connection details shown in the UI.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const TUNNEL_INTERFACE = 'CloudflareWARP';

const DAEMON_HINT = 'Start it with: sudo systemctl start warp-svc';

// Human readable wording for the daemon's status/error reason identifiers.
// Keys are matched as-is (serde variant names) and as legacy display strings.
const REASON_TEXT = {
    Manual: 'Disconnected manually',
    'Manual Disconnection': 'Disconnected manually',
    DisabledForWiFi: 'Disabled on Wi-Fi',
    'Disabled for WiFi': 'Disabled on Wi-Fi',
    DisabledForEthernet: 'Disabled on Ethernet',
    'Disabled for Ethernet': 'Disabled on Ethernet',
    DisabledForNetwork: 'Disabled for this network',
    'Disabled for Network': 'Disabled for this network',
    DisabledByOverride: 'Disabled by override',
    'Disabled by Override': 'Disabled by override',
    Paused: 'Paused',
    EmergencyDisconnect: 'Emergency disconnect',
    SettingsChanged: 'Settings changed',
    RegistrationChanged: 'Registration changed',
    InternalTunnelError: 'Internal tunnel error',
    InternalmTLSError: 'Internal mTLS error',
    mTLSError: 'mTLS error',
    NoNetwork: 'No network',
    RegistrationMissing: 'Not registered',
    FailedToSetMtls: 'Could not set up mTLS',
    ConnectivityCheckFailed: 'Connectivity check failed',
    Port53Bound: 'Port 53 is in use',
    ProxyAddressBound: 'Proxy address is in use',
    TLSInterceptionBlockingDOH: 'TLS interception blocking DoH',
    CaptivePortalDetected: 'Captive portal detected',
    CaptivePortalTimedOut: 'Captive portal timed out',
    Timeout: 'Timed out',
    Unknown: 'Unknown reason',
};

// Hints shown underneath a status message when the problem has an easy fix.
const REASON_HINTS = {
    RegistrationMissing: 'Register first: warp-cli registration new',
    NoNetwork: 'Connect to a network first',
};

// ---------------------------------------------------------------------------
// Locating helper binaries
// ---------------------------------------------------------------------------

export function warpCliPath() {
    const found = GLib.find_program_in_path('warp-cli');
    if (found)
        return found;
    for (const candidate of ['/usr/bin/warp-cli', '/usr/local/bin/warp-cli']) {
        if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE))
            return candidate;
    }
    return null;
}

export function ipPath() {
    const found = GLib.find_program_in_path('ip');
    if (found)
        return found;
    for (const candidate of ['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip', '/bin/ip']) {
        if (GLib.file_test(candidate, GLib.FileTest.EXISTS))
            return candidate;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Subprocess helpers
// ---------------------------------------------------------------------------

/** Run a command asynchronously and resolve with {stdout, stderr, ok}. */
export function runCommand(argv, cancellable = null) {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            reject(e);
            return;
        }

        proc.communicate_utf8_async(null, cancellable, (p, res) => {
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(res);
                resolve({
                    stdout: stdout ?? '',
                    stderr: stderr ?? '',
                    ok: p.get_successful(),
                });
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function splitCamel(text) {
    return String(text)
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/_/g, ' ')
        .trim();
}

export function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes))
        return null;
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = bytes;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) {
        value /= 1024;
        i++;
    }
    const rounded = i === 0 || value >= 100 ? Math.round(value) : value.toFixed(1);
    return `${rounded} ${units[i]}`;
}

export function formatDuration(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds))
        return null;
    seconds = Math.max(0, Math.round(seconds));
    if (seconds < 60)
        return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60)
        return `${minutes}m ${seconds % 60}s`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
}

/** Find the first value for `key` anywhere in a nested object/array. */
export function deepFind(obj, key) {
    if (!obj || typeof obj !== 'object')
        return undefined;
    if (Array.isArray(obj)) {
        for (const item of obj) {
            const found = deepFind(item, key);
            if (found !== undefined)
                return found;
        }
        return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(obj, key))
        return obj[key];
    for (const value of Object.values(obj)) {
        const found = deepFind(value, key);
        if (found !== undefined)
            return found;
    }
    return undefined;
}

export function formatHealth(health) {
    if (health == null)
        return null;
    if (typeof health === 'string') {
        if (/degraded/i.test(health))
            return 'Degraded';
        if (/healthy/i.test(health))
            return 'Healthy';
        return splitCamel(health);
    }
    if (typeof health === 'object') {
        const key = Object.keys(health)[0];
        if (!key)
            return null;
        let result = /degraded/i.test(key) ? 'Degraded' : splitCamel(key);
        const detail = health[key];
        if (detail && typeof detail === 'object') {
            const parts = [];
            if (typeof detail.loss_percent === 'number')
                parts.push(`loss ${detail.loss_percent}%`);
            if (typeof detail.rtt_ms === 'number')
                parts.push(`rtt ${Math.round(detail.rtt_ms)} ms`);
            if (parts.length)
                result += ` (${parts.join(', ')})`;
        }
        return result;
    }
    return String(health);
}

export function humanize(value) {
    if (value == null)
        return null;
    if (REASON_TEXT[value])
        return REASON_TEXT[value];
    const split = splitCamel(value);
    return REASON_TEXT[split] ?? split;
}

export function formatReason(reason) {
    if (reason == null)
        return null;
    if (typeof reason === 'string')
        return humanize(reason);
    if (typeof reason === 'object') {
        const key = Object.keys(reason)[0];
        if (!key)
            return null;
        const base = humanize(key);
        const value = reason[key];
        if (typeof value === 'string')
            return `${base} (${humanize(value)})`;
        return base;
    }
    return String(reason);
}

function reasonHint(reason) {
    if (reason == null)
        return null;
    const key = typeof reason === 'string'
        ? reason
        : Object.keys(reason)[0];
    return key ? REASON_HINTS[key] ?? null : null;
}

// ---------------------------------------------------------------------------
// Talking to warp-cli
// ---------------------------------------------------------------------------

/**
 * Parse output of older warp-cli versions that do not support JSON output.
 * Returns null when the text is not recognised.
 */
function parsePlainStatus(stdout, stderr) {
    const combined = `${stdout}\n${stderr}`;

    if (/Unable to connect to the CloudflareWARP daemon/i.test(combined)) {
        return {
            state: 'error',
            message: 'Daemon not running',
            hint: DAEMON_HINT,
        };
    }

    const match = combined.match(/Status update:\s*(Connected|Disconnected|Connecting|Unable)/i);
    if (!match)
        return null;

    switch (match[1].toLowerCase()) {
    case 'connected': {
        const health = combined.match(/Network(?: Health)?:\s*([^)\n]+)/i);
        return {
            state: 'connected',
            health: health?.[1]?.trim() ?? null,
            raw: 'Connected',
        };
    }
    case 'disconnected': {
        const reason = combined.match(/Reason:\s*([^\n]+)/i);
        return {
            state: 'disconnected',
            reason: reason?.[1]?.trim() ?? null,
            raw: 'Disconnected',
        };
    }
    case 'connecting':
        return {state: 'connecting', raw: 'Connecting'};
    default: {
        const reason = combined.match(/Reason:\s*([^\n]+)/i);
        return {
            state: 'error',
            message: reason ? `Unable: ${humanize(reason[1].trim())}` : 'Unable',
            raw: 'Unable',
        };
    }
    }
}

/**
 * Query the daemon status. Resolves to:
 *   {state: 'connected'|'connecting'|'disconnected'|'error',
 *    health, reason, edgeIp, message, hint, raw}
 */
export async function fetchStatus(cancellable = null) {
    const cli = warpCliPath();
    if (!cli) {
        return {
            state: 'error',
            message: 'warp-cli not found',
            hint: 'Install the Cloudflare WARP client (cloudflare-warp)',
        };
    }

    let result;
    try {
        result = await runCommand([cli, '-j', 'status'], cancellable);
    } catch (e) {
        if (cancellable?.is_cancelled())
            throw e;
        return {
            state: 'error',
            message: 'warp-cli could not be started',
            hint: String(e.message ?? e),
        };
    }

    let data = null;
    try {
        data = JSON.parse(result.stdout);
    } catch {
        data = null;
    }

    if (!data || typeof data !== 'object') {
        const plain = parsePlainStatus(result.stdout, result.stderr);
        if (plain)
            return plain;

        const stderr = result.stderr.trim();
        return {
            state: 'error',
            message: 'Unexpected output from warp-cli',
            hint: stderr || 'Run "warp-cli status" in a terminal for details',
        };
    }

    if (data.code) {
        if (data.code === 'FailedToConnectToDaemon') {
            return {
                state: 'error',
                message: 'Daemon not running',
                hint: DAEMON_HINT,
            };
        }
        return {
            state: 'error',
            message: humanize(data.code),
            hint: data.error ?? null,
        };
    }

    const raw = data.status ?? '';
    switch (raw) {
    case 'Connected':
        return {
            state: 'connected',
            // Newer clients report the network health state in `reason`
            health: data.network_health ?? data.reason ?? null,
            edgeIp: data.edge_connection_source_ip ?? null,
            raw,
        };
    case 'Connecting':
        return {state: 'connecting', raw};
    case 'Disconnected':
        return {state: 'disconnected', reason: data.reason ?? null, raw};
    case 'Unable':
        return {
            state: 'error',
            reason: data.reason ?? null,
            message: `Unable: ${formatReason(data.reason) ?? 'unknown'}`,
            hint: reasonHint(data.reason),
            raw,
        };
    default:
        return {
            state: 'error',
            message: `Unknown status: ${raw || 'empty'}`,
            raw,
        };
    }
}

/** Drop placeholder endpoints such as "::" or "0.0.0.0". */
function validEndpoint(value) {
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed === '::' || trimmed === '0.0.0.0')
        return null;
    return trimmed;
}

/** Collect tunnel interface addresses, endpoints and traffic counters. */
export async function fetchDetails(cancellable = null) {
    const details = {};
    const cli = warpCliPath();
    if (!cli)
        return details;

    const statsPromise = runCommand([cli, '-j', 'tunnel', 'stats'],
        cancellable).catch(() => null);

    const ipPromise = (async () => {
        const ip = ipPath();
        if (!ip)
            return null;
        return runCommand([ip, '-j', 'addr', 'show', 'dev', TUNNEL_INTERFACE],
            cancellable).catch(() => null);
    })();

    const [statsResult, ipResult] = await Promise.all([statsPromise, ipPromise]);

    if (statsResult?.stdout) {
        let stats = null;
        try {
            stats = JSON.parse(statsResult.stdout);
        } catch {
            stats = null;
        }
        if (stats && !stats.code) {
            const edgeInfo = deepFind(stats, 'edge_info') ?? {};
            details.edgeV4 = validEndpoint(deepFind(stats, 'v4_endpoint') ?? edgeInfo.v4_endpoint);
            details.edgeV6 = validEndpoint(deepFind(stats, 'v6_endpoint') ?? edgeInfo.v6_endpoint);
            details.bytesSent = deepFind(stats, 'bytes_sent');
            details.bytesReceived = deepFind(stats, 'bytes_received');
            details.latencyMs = deepFind(stats, 'estimated_latency_ms');
            details.loss = deepFind(stats, 'estimated_loss');
            details.handshakeSeconds =
                deepFind(stats, 'secs_since_last_handshake') ??
                deepFind(stats, 'time_since_handshake');
            details.protocol = deepFind(stats, 'protocol') ?? null;
            const edge = deepFind(stats, 'edge');
            details.colo = edge && typeof edge === 'object' ? edge.colo ?? null : null;
        }
    }

    if (ipResult?.stdout) {
        let addresses = null;
        try {
            addresses = JSON.parse(ipResult.stdout);
        } catch {
            addresses = null;
        }
        if (Array.isArray(addresses)) {
            const ips = [];
            for (const iface of addresses) {
                for (const info of iface.addr_info ?? []) {
                    if (!info.local)
                        continue;
                    if (info.family === 'inet6' && /^fe80:/i.test(info.local))
                        continue;
                    ips.push(info.local);
                }
            }
            if (ips.length)
                details.tunnelIps = ips;
        }
    }

    return details;
}

// ---------------------------------------------------------------------------
// Text formatting for the UI
// ---------------------------------------------------------------------------

export function buildTooltipText(status, details) {
    if (!status)
        return 'Cloudflare WARP';

    switch (status.state) {
    case 'connected': {
        const lines = ['Cloudflare WARP: Connected'];

        const health = formatHealth(status.health);
        if (health)
            lines.push(`Health: ${health}`);

        const ips = details?.tunnelIps;
        if (ips?.length)
            lines.push(`Tunnel IP: ${ips.join(', ')}`);

        const edge = status.edgeIp ?? details?.edgeV4 ?? details?.edgeV6;
        if (edge) {
            lines.push(details?.colo
                ? `Edge: ${edge} (${details.colo})`
                : `Edge: ${edge}`);
        }

        if (details?.protocol)
            lines.push(`Protocol: ${details.protocol}`);

        const stats = [];
        if (typeof details?.latencyMs === 'number')
            stats.push(`Latency: ${Math.round(details.latencyMs)} ms`);
        if (typeof details?.loss === 'number')
            stats.push(`Loss: ${(details.loss * 100).toFixed(1)}%`);
        if (stats.length)
            lines.push(stats.join('  ·  '));

        const sent = formatBytes(details?.bytesSent);
        const received = formatBytes(details?.bytesReceived);
        if (sent || received)
            lines.push(`Traffic: ↑ ${sent ?? '?'}  ↓ ${received ?? '?'}`);

        const handshake = formatDuration(details?.handshakeSeconds);
        if (handshake)
            lines.push(`Last handshake: ${handshake} ago`);

        return lines.join('\n');
    }
    case 'connecting':
        return 'Cloudflare WARP: Connecting…';
    case 'disconnected': {
        const reason = formatReason(status.reason);
        return reason
            ? `Cloudflare WARP: Disconnected\nReason: ${reason}`
            : 'Cloudflare WARP: Disconnected';
    }
    case 'error':
    default: {
        const lines = [`Cloudflare WARP: ${status.message ?? 'Unknown'}`];
        if (status.hint)
            lines.push(status.hint);
        return lines.join('\n');
    }
    }
}

export function buildMenuStatusText(status) {
    if (!status)
        return 'Checking status…';

    switch (status.state) {
    case 'connected': {
        const health = formatHealth(status.health);
        return health ? `Connected (${health})` : 'Connected';
    }
    case 'connecting':
        return 'Connecting…';
    case 'disconnected':
        return `Disconnected (${formatReason(status.reason) ?? 'unknown'})`;
    case 'error':
    default:
        return status.message ?? 'Unknown';
    }
}
