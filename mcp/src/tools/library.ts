import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import type { EasyEdaLibraryComponent } from '@copilot/shared/types/component';
import * as z from 'zod/v4';
import { Bridge } from '../bridge';
import { TEMP_DIR } from '../utils/dirs';
import { isRecord } from '../utils/utils';
import { textResult } from '../utils/tool-result';

const MAX_DATASHEET_BYTES = 50 * 1024 * 1024;
const MAX_PRODUCT_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 30_000;

type DownloadedResource = {
    bytes: Uint8Array;
    contentType: string;
    finalUrl: string;
};

function isPrivateIpv4(address: string) {
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
    const [a, b] = parts;
    return a === 0
        || a === 10
        || a === 127
        || a >= 224
        || a === 169 && b === 254
        || a === 172 && b >= 16 && b <= 31
        || a === 192 && b === 168
        || a === 100 && b >= 64 && b <= 127
        || a === 198 && (b === 18 || b === 19);
}

function isPrivateIpv6(address: string) {
    const normalized = address.toLowerCase().split('%')[0];
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return true;
    if (normalized.startsWith('::ffff:')) {
        const mapped = normalized.slice('::ffff:'.length);
        return isIP(mapped) === 4 ? isPrivateIpv4(mapped) : true;
    }
    return false;
}

function isPrivateAddress(address: string) {
    const family = isIP(address);
    if (family === 4) return isPrivateIpv4(address);
    if (family === 6) return isPrivateIpv6(address);
    return true;
}

async function assertPublicHttpUrl(value: string) {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error(`Invalid datasheet URL: ${value}`);
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`Unsupported datasheet URL protocol: ${url.protocol}`);
    }
    if (url.username || url.password) throw new Error('Datasheet URLs with embedded credentials are not allowed.');

    const hostname = url.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
        throw new Error('Datasheet URL points to a local hostname.');
    }

    const directFamily = isIP(hostname);
    if (directFamily && isPrivateAddress(hostname)) {
        throw new Error('Datasheet URL points to a private network address.');
    }

    if (!directFamily) {
        const addresses = await lookup(hostname, { all: true, verbatim: true });
        if (!addresses.length || addresses.some(result => isPrivateAddress(result.address))) {
            throw new Error('Datasheet host does not resolve exclusively to public addresses.');
        }
    }

    return url;
}

async function readLimitedBody(response: Response, maxBytes: number) {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new Error(`Remote file exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB size limit.`);
    }
    if (!response.body) throw new Error('Remote server returned an empty response body.');

    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    let total = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) throw new Error(`Remote file exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB size limit.`);
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

async function fetchPublicResource(initialUrl: string, accept: string, maxBytes: number): Promise<DownloadedResource> {
    let currentUrl = initialUrl;

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
        const url = await assertPublicHttpUrl(currentUrl);
        const response = await fetch(url, {
            redirect: 'manual',
            headers: {
                Accept: accept,
                'User-Agent': 'easyeda-copilot-mcp/1.1.5',
            },
            signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) throw new Error(`Datasheet server returned HTTP ${response.status} without a redirect location.`);
            currentUrl = new URL(location, url).toString();
            continue;
        }
        if (!response.ok) throw new Error(`Datasheet request failed with HTTP ${response.status}.`);

        return {
            bytes: await readLimitedBody(response, maxBytes),
            contentType: response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '',
            finalUrl: url.toString(),
        };
    }

    throw new Error(`Datasheet download exceeded ${MAX_REDIRECTS} redirects.`);
}

function normalizeExternalUrl(value: string, baseUrl?: string | null) {
    if (value.startsWith('//')) return `https:${value}`;
    try {
        return new URL(value, baseUrl ?? undefined).toString();
    } catch {
        return null;
    }
}

function findDatasheetUrlInProductPage(html: string, productUrl: string) {
    const decoded = html
        .replaceAll('\\/', '/')
        .replaceAll('\\u002F', '/')
        .replaceAll('\\u002f', '/')
        .replaceAll('&amp;', '&');
    const absoluteMatch = decoded.match(/https?:\/\/datasheet\.lcsc\.com\/[^"'<>\s]+?\.pdf(?:\?[^"'<>\s]*)?/i);
    if (absoluteMatch) return absoluteMatch[0];

    const protocolRelativeMatch = decoded.match(/\/\/datasheet\.lcsc\.com\/[^"'<>\s]+?\.pdf(?:\?[^"'<>\s]*)?/i);
    if (protocolRelativeMatch) return `https:${protocolRelativeMatch[0]}`;

    const genericPdfMatch = decoded.match(/href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/i);
    return genericPdfMatch ? normalizeExternalUrl(genericPdfMatch[1], productUrl) : null;
}

async function resolveDatasheetUrl(component: EasyEdaLibraryComponent) {
    const directUrl = component.datasheet_url
        ? normalizeExternalUrl(component.datasheet_url, component.lcsc.product_url)
        : null;
    if (directUrl) return { url: directUrl, discoveredFrom: 'easyeda_component_properties' };

    const productUrl = component.lcsc.product_url;
    if (!productUrl) {
        throw new Error('EasyEDA did not provide a datasheet URL and this component has no LCSC part number for fallback discovery.');
    }

    const page = await fetchPublicResource(productUrl, 'text/html,application/xhtml+xml', MAX_PRODUCT_PAGE_BYTES);
    const html = new TextDecoder().decode(page.bytes);
    const discoveredUrl = findDatasheetUrlInProductPage(html, page.finalUrl);
    if (!discoveredUrl) {
        throw new Error(`No downloadable PDF datasheet was found on the LCSC product page: ${productUrl}`);
    }
    return { url: discoveredUrl, discoveredFrom: 'lcsc_product_page' };
}

function isPdf(bytes: Uint8Array) {
    return bytes.length >= 5
        && bytes[0] === 0x25
        && bytes[1] === 0x50
        && bytes[2] === 0x44
        && bytes[3] === 0x46
        && bytes[4] === 0x2D;
}

function safeFileStem(component: EasyEdaLibraryComponent) {
    const value = component.manufacturer_part_number
        ?? component.lcsc_part_number
        ?? component.name
        ?? 'component';
    const sanitized = [...value]
        .map(character => character.charCodeAt(0) <= 31 || '<>:"/\\|?*'.includes(character) ? '_' : character)
        .join('')
        .replace(/\s+/g, '_')
        .slice(0, 80);
    return sanitized || 'component';
}

function asComponent(value: unknown): EasyEdaLibraryComponent {
    if (!isRecord(value)
        || typeof value.device_uuid !== 'string'
        || typeof value.library_uuid !== 'string'
        || !isRecord(value.lcsc)) {
        throw new Error('EasyEDA returned malformed component details.');
    }
    return value as unknown as EasyEdaLibraryComponent;
}

const componentIdentitySchema = z.object({
    device_uuid: z.string().min(1).describe('EasyEDA device UUID returned by search_easyeda_library.'),
    library_uuid: z.string().min(1).describe('EasyEDA library UUID returned by search_easyeda_library.'),
    source: z.enum(['easyeda', 'lcsc']).default('easyeda').describe('Original search source. Use lcsc for an LCSC candidate.'),
});

export function registerLibraryTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'search_easyeda_library',
        {
            title: 'Search EasyEDA Component Library',
            description: 'Search the connected EasyEDA library and return normalized component candidates with all useful API metadata, including raw properties, symbol/footprint/model references, LCSC stock and price, and JLCPCB assembly status when available. EasyEDA free-text search is fully supported. Exact LCSC C-numbers are fully supported; free-text source=lcsc is best-effort because the public extension API does not expose the separate LCSC Electronics search engine.',
            inputSchema: z.object({
                query: z.string().min(1).describe('Part number, LCSC C-number, manufacturer part number, or descriptive search text.'),
                source: z.enum(['easyeda', 'lcsc']).default('easyeda').describe('Search source. Use lcsc for LCSC candidates; arbitrary LCSC text search has partial coverage.'),
                library_scope: z.enum(['system', 'personal', 'project', 'favorite']).default('system').describe('EasyEDA library scope. System is the normal public component library.'),
                library_uuid: z.string().min(1).optional().describe('Optional explicit library UUID. Overrides library_scope resolution.'),
                category: z.string().min(1).optional().describe('Optional post-filter matched against returned classification, name, and description.'),
                jlcpcb_assembly: z.enum(['any', 'preferred', 'required']).default('any').describe('required filters to known JLCPCB-supported parts; preferred sorts supported parts first; any leaves order unchanged.'),
                jlcpcb_part_class: z.enum(['any', 'standard', 'extended']).default('any').describe('Optional JLCPCB part-class filter.'),
                in_stock_only: z.boolean().default(false).describe('Only return candidates with positive relevant stock. Stock is a point-in-time value.'),
                page: z.number().int().min(1).default(1),
                limit: z.number().int().min(1).max(50).default(20),
            }),
        },
        async input => {
            const result = await bridge.requestEasyEda('search-easyeda-library', input, 120_000);
            return textResult(result);
        },
    );

    server.registerTool(
        'get_easyeda_component_details',
        {
            title: 'Get EasyEDA Component Details',
            description: 'Read the full current EasyEDA library record for one selected search result. Use this before datasheet analysis or placement. Missing JLCPCB fields are reported as unknown and must not be interpreted as unsupported.',
            inputSchema: componentIdentitySchema,
        },
        async input => {
            const result = await bridge.requestEasyEda('get-easyeda-component-details', input, 120_000);
            return textResult(result);
        },
    );

    server.registerTool(
        'download_component_datasheet',
        {
            title: 'Download Component Datasheet',
            description: 'Download the PDF datasheet for one selected EasyEDA library component into the local EasyEDA Copilot MCP temporary directory. The tool first uses the EasyEDA datasheet property, then tries the official LCSC product page when a C-number exists. Read and analyze the returned local PDF against the user requirements; cite PDF page numbers and mark missing facts as unknown.',
            inputSchema: componentIdentitySchema,
        },
        async input => {
            const component = asComponent(await bridge.requestEasyEda('get-easyeda-component-details', input, 120_000));
            const resolved = await resolveDatasheetUrl(component);
            const downloaded = await fetchPublicResource(resolved.url, 'application/pdf,application/octet-stream;q=0.9,*/*;q=0.1', MAX_DATASHEET_BYTES);
            if (!isPdf(downloaded.bytes)) {
                throw new Error(`Downloaded resource is not a PDF (content-type: ${downloaded.contentType || 'unknown'}).`);
            }

            const datasheetDir = join(TEMP_DIR, 'datasheets');
            await mkdir(datasheetDir, { recursive: true });
            const fileName = `${safeFileStem(component)}-${component.device_uuid.slice(0, 8)}.pdf`;
            const filePath = join(datasheetDir, fileName);
            await writeFile(filePath, downloaded.bytes);

            return textResult({
                downloaded: true,
                analysis_ready: true,
                device_uuid: component.device_uuid,
                library_uuid: component.library_uuid,
                manufacturer_part_number: component.manufacturer_part_number,
                lcsc_part_number: component.lcsc_part_number,
                path: filePath,
                file_name: fileName,
                mime_type: 'application/pdf',
                bytes: downloaded.bytes.byteLength,
                sha256: createHash('sha256').update(downloaded.bytes).digest('hex'),
                source_url: downloaded.finalUrl,
                discovered_from: resolved.discoveredFrom,
                retrieved_at: new Date().toISOString(),
                analysis_instruction: 'Inspect this local PDF and compare the electrical, thermal, mechanical, package, pinout, and application requirements with the user request. Cite the supporting PDF page for every decisive claim and use unknown when the datasheet does not provide the fact.',
            });
        },
    );

    server.registerTool(
        'place_easyeda_component',
        {
            title: 'Place EasyEDA Library Component',
            description: 'Attach one explicitly selected EasyEDA library component to the cursor in the currently open schematic page. The user must click the canvas to complete placement. This command does not order components or start PCB assembly.',
            inputSchema: componentIdentitySchema.extend({
                sub_part_name: z.string().min(1).optional().describe('Required selection for a multi-part component; use a value returned by get_easyeda_component_details.'),
            }),
        },
        async input => {
            const result = await bridge.requestEasyEda('place-easyeda-component', input, 120_000);
            return textResult(result);
        },
    );
}
