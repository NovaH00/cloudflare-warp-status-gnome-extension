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

// ---------------------------------------------------------------------------
// Locating helper binaries
// ---------------------------------------------------------------------------

export function warpCliPath() {
    return GLib.find_program_in_path('warp-cli') ?? '/usr/bin/warp-cli';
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

export function formatReason(reason) {
    if (reason == null)
        return null;
    if (typeof reason === 'string')
        return splitCamel(reason);
    if (typeof reason === 'object') {
        const key = Object.keys(reason)[0];
        if (!key)
            return null;
        const base = splitCamel(key);
        const value = reason[key];
        if (typeof value === 'string')
            return `${base} (${splitCamel(value)})`;
        return base;
    }
    return String(reason);
}

// ---------------------------------------------------------------------------
// Talking to warp-cli
// ---------------------------------------------------------------------------

/**
 * Query the daemon status. Resolves to:
 *   {state: 'connected'|'connecting'|'disconnected'|'error',
 *    health, reason, edgeIp, message, raw}
 */
export async function fetchStatus(cancellable = null) {
    let result;
    try {
        result = await runCommand([warpCliPath(), '-j', 'status'], cancellable);
    } catch (e) {
        if (cancellable?.is_cancelled())
            throw e;
        return {
            state: 'error',
            message: 'warp-cli could not be started',
            raw: String(e.message ?? e),
        };
    }

    let data = null;
    try {
        data = JSON.parse(result.stdout);
    } catch {
        data = null;
    }

    if (!data || typeof data !== 'object') {
        return {
            state: 'error',
            message: result.stderr.trim() || 'Unexpected output from warp-cli',
        };
    }

    if (data.code) {
        const daemonDown = data.code === 'FailedToConnectToDaemon';
        return {
            state: 'error',
            daemonDown,
            message: daemonDown
                ? 'Daemon not running'
                : (data.error ?? splitCamel(data.code)),
        };
    }

    const raw = data.status ?? '';
    switch (raw) {
    case 'Connected':
        return {
            state: 'connected',
            health: data.network_health ?? null,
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

/** Collect tunnel interface addresses, endpoints and traffic counters. */
export async function fetchDetails(cancellable = null) {
    const details = {};

    const statsPromise = runCommand([warpCliPath(), '-j', 'tunnel', 'stats'],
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
            const edgeInfo = deepFind(stats, 'edge_info');
            details.edgeV4 = edgeInfo?.v4_endpoint ?? null;
            details.edgeV6 = edgeInfo?.v6_endpoint ?? null;
            details.bytesSent = deepFind(stats, 'bytes_sent');
            details.bytesReceived = deepFind(stats, 'bytes_received');
            details.latencyMs = deepFind(stats, 'estimated_latency_ms');
            details.loss = deepFind(stats, 'estimated_loss');
            details.handshakeSeconds = deepFind(stats, 'time_since_handshake');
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
        if (edge)
            lines.push(`Edge: ${edge}`);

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
    default:
        return `Cloudflare WARP: ${status.message ?? 'Unknown'}`;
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
