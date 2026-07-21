import type {
    ComponentLibraryScope,
    ComponentLibrarySource,
    ComponentLibrarySourceCoverage,
    EasyEdaLibraryComponent,
    EasyEdaLibrarySearchResult,
    JlcpcbAssemblyFilter,
    JlcpcbPartClass,
    LibraryAssetReference,
} from '@copilot/shared/types/component';
import { withTimeout } from './utils';

const API_PAGE_SIZE = 100;
const MAX_API_PAGES = 5;
const LIBRARY_OPERATION_TIMEOUT_MS = 30_000;

type PrimitiveProperty = string | number | boolean | null;
type UnknownRecord = Record<string, unknown>;

export type SearchEasyEdaLibraryInput = {
    query: string;
    source?: ComponentLibrarySource;
    library_scope?: ComponentLibraryScope;
    library_uuid?: string;
    category?: string;
    jlcpcb_assembly?: JlcpcbAssemblyFilter;
    jlcpcb_part_class?: 'any' | Exclude<JlcpcbPartClass, 'unknown'>;
    in_stock_only?: boolean;
    page?: number;
    limit?: number;
};

export type GetEasyEdaComponentDetailsInput = {
    device_uuid: string;
    library_uuid: string;
    source?: ComponentLibrarySource;
};

export type PlaceEasyEdaComponentInput = GetEasyEdaComponentDetailsInput & {
    sub_part_name?: string;
};

function isRecord(value: unknown): value is UnknownRecord {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): UnknownRecord {
    return isRecord(value) ? value : {};
}

function primitiveValue(value: unknown): PrimitiveProperty | undefined {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    return undefined;
}

function normalizeKey(value: string) {
    return value.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function collectPropertyOwners(searchItem: UnknownRecord, detail?: UnknownRecord) {
    const searchProperty = asRecord(searchItem.property);
    const detailProperty = asRecord(detail?.property);

    return [
        searchItem,
        searchProperty,
        asRecord(searchItem.otherProperty),
        detail ?? {},
        detailProperty,
        asRecord(detailProperty.otherProperty),
        asRecord(detail?.otherProperty),
    ];
}

function collectRawProperties(searchItem: UnknownRecord, detail?: UnknownRecord) {
    const output: Record<string, PrimitiveProperty> = {};
    const owners = collectPropertyOwners(searchItem, detail);
    const businessKeys = new Set([
        'manufacturer',
        'manufacturerId',
        'supplier',
        'supplierId',
        'jlcInventory',
        'jlcPrice',
        'lcscInventory',
        'lcscPrice',
        'jlcLibraryCategory',
        'datasheet',
        'datasheetUrl',
    ]);

    for (const [ownerIndex, owner] of owners.entries()) {
        const includeAll = ownerIndex === 2 || ownerIndex === 5 || ownerIndex === 6;
        for (const [key, value] of Object.entries(owner)) {
            if (!includeAll && !businessKeys.has(key)) continue;
            const primitive = primitiveValue(value);
            if (primitive !== undefined && output[key] === undefined) output[key] = primitive;
        }
    }

    return Object.fromEntries(Object.entries(output).sort(([a], [b]) => a.localeCompare(b)));
}

function findProperty(searchItem: UnknownRecord, detail: UnknownRecord | undefined, aliases: string[]) {
    const normalizedAliases = new Set(aliases.map(normalizeKey));
    for (const owner of collectPropertyOwners(searchItem, detail)) {
        for (const [key, value] of Object.entries(owner)) {
            if (normalizedAliases.has(normalizeKey(key))) return value;
        }
    }
    return undefined;
}

function readString(searchItem: UnknownRecord, detail: UnknownRecord | undefined, aliases: string[]) {
    const value = findProperty(searchItem, detail, aliases);
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
}

function numberFromValue(value: unknown) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string') return null;

    let normalized = value.trim().replace(/[^0-9.,+\-]/g, '');
    if (!normalized) return null;

    if (normalized.includes('.') && normalized.includes(',')) {
        normalized = normalized.replaceAll(',', '');
    } else if (normalized.includes(',')) {
        const commaParts = normalized.split(',');
        normalized = commaParts.length > 2 || commaParts.at(-1)?.length === 3
            ? commaParts.join('')
            : normalized.replace(',', '.');
    }

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

function readNumber(searchItem: UnknownRecord, detail: UnknownRecord | undefined, aliases: string[]) {
    return numberFromValue(findProperty(searchItem, detail, aliases));
}

function readBoolean(searchItem: UnknownRecord, detail: UnknownRecord | undefined, aliases: string[]) {
    const value = findProperty(searchItem, detail, aliases);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value !== 'string') return null;

    const normalized = normalizeKey(value);
    if (['true', 'yes', 'supported', 'available', '1'].includes(normalized)) return true;
    if (['false', 'no', 'unsupported', 'unavailable', '0'].includes(normalized)) return false;
    return null;
}

function readUrl(searchItem: UnknownRecord, detail: UnknownRecord | undefined, aliases: string[]) {
    const value = readString(searchItem, detail, aliases);
    if (!value) return null;
    if (/^https?:\/\//i.test(value) || value.startsWith('//')) return value;
    return null;
}

function assetReference(value: unknown, fallbackName?: unknown): LibraryAssetReference | null {
    const record = asRecord(value);
    const uuid = typeof record.uuid === 'string' ? record.uuid.trim() : '';
    const libraryUuid = typeof record.libraryUuid === 'string' ? record.libraryUuid.trim() : '';
    if (!uuid || !libraryUuid) return null;

    const explicitName = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : null;
    const legacyName = typeof fallbackName === 'string' && fallbackName.trim() ? fallbackName.trim() : null;
    return {
        name: explicitName ?? legacyName,
        uuid,
        library_uuid: libraryUuid,
    };
}

function readClassification(searchItem: UnknownRecord, detail?: UnknownRecord) {
    const classification = searchItem.classification ?? detail?.classification;
    if (Array.isArray(classification)) {
        return classification.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
    }
    if (!isRecord(classification)) return [];

    return [classification.primaryClassificationUuid, classification.secondaryClassificationUuid]
        .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
}

function readImageUuids(searchItem: UnknownRecord, detail?: UnknownRecord) {
    const association = asRecord(detail?.association);
    const candidates = [searchItem.imageUuid, association.images];
    const result = new Set<string>();

    for (const candidate of candidates) {
        const values = Array.isArray(candidate) ? candidate : [candidate];
        for (const value of values) {
            if (typeof value === 'string' && value.trim()) result.add(value.trim());
        }
    }

    return [...result];
}

function readSubPartNames(detail?: UnknownRecord) {
    if (!Array.isArray(detail?.subPartNames)) return [];
    return detail.subPartNames.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
}

function normalizePartClass(value: string | null): JlcpcbPartClass {
    if (!value) return 'unknown';
    const normalized = normalizeKey(value);
    if (normalized.includes('standard') || normalized.includes('basic') || normalized.includes('基础')) return 'standard';
    if (normalized.includes('extend') || normalized.includes('extended') || normalized.includes('扩展')) return 'extended';
    return 'unknown';
}

function lcscPartNumber(searchItem: UnknownRecord, detail?: UnknownRecord) {
    const value = readString(searchItem, detail, [
        'supplierId',
        'LCSC Part Number',
        'LCSC Part #',
        'LCSC Part',
        'LCSC Part Number/Code',
        'LCSC Code',
        'Supplier Part Number',
        'Supplier Part',
        '立创商城编号',
        '立创编号',
    ]);
    if (!value) return null;
    const match = value.match(/\bC\d+\b/i);
    return match ? match[0].toUpperCase() : null;
}

function normalizeComponent(
    value: unknown,
    source: ComponentLibrarySource,
    sourceCoverage: ComponentLibrarySourceCoverage,
    fallbackLibraryUuid: string,
    detailValue?: unknown,
): EasyEdaLibraryComponent {
    const searchItem = asRecord(value);
    const detail = isRecord(detailValue) ? detailValue : undefined;
    const association = asRecord(detail?.association);
    const property = asRecord(detail?.property);
    const deviceUuid = readString(searchItem, detail, ['uuid']) ?? '';
    const libraryUuid = readString(searchItem, detail, ['libraryUuid']) ?? fallbackLibraryUuid;
    const partNumber = lcscPartNumber(searchItem, detail);

    const lcscStock = readNumber(searchItem, detail, [
        'lcscInventory',
        'LCSC Inventory',
        'LCSC Stock',
        'LCSC Electronics Stock',
        '立创商城库存',
    ]);
    const lcscPrice = readNumber(searchItem, detail, [
        'lcscPrice',
        'LCSC Price',
        'LCSC Electronics Price',
        '立创商城价格',
    ]);
    const jlcStock = readNumber(searchItem, detail, [
        'jlcInventory',
        'JLC Inventory',
        'JLC Stock',
        'JLCPCB Stock',
        'JLCPCB SMT Stock',
        'JLCPCB SMT Service',
        '嘉立创库存',
    ]);
    const jlcPrice = readNumber(searchItem, detail, [
        'jlcPrice',
        'JLC Price',
        'JLCPCB Price',
        '嘉立创价格',
    ]);
    const partClass = normalizePartClass(readString(searchItem, detail, [
        'jlcLibraryCategory',
        'JLC Library Category',
        'JLCPCB Part Class',
        'JLC Part Class',
        '嘉立创贴片库类别',
    ]));
    const explicitAssembly = readBoolean(searchItem, detail, [
        'JLCPCB Assembly',
        'JLCPCB Assembled',
        'JLCPCB Mounted',
        'SMT Assembly',
        'JLCPCB贴装',
    ]);
    const assemblyStatus = explicitAssembly === false
        ? 'not_supported'
        : explicitAssembly === true || partClass !== 'unknown' || jlcStock !== null || jlcPrice !== null
            ? 'supported'
            : 'unknown';

    const symbol = assetReference(searchItem.symbol ?? association.symbol, searchItem.symbolName);
    const footprint = assetReference(searchItem.footprint ?? association.footprint, searchItem.footprintName);
    const model3d = assetReference(searchItem.model3D ?? association.model3D, searchItem.model3DName);
    const manufacturer = readString(searchItem, detail, ['manufacturer', 'Manufacturer', 'Brand', '制造商']);
    const manufacturerPartNumber = readString(searchItem, detail, [
        'manufacturerId',
        'Manufacturer Part Number',
        'Manufacturer Part',
        'MFR Part',
        'MPN',
        'Part Number',
        '制造商编号',
    ]);
    const supplier = readString(searchItem, detail, ['supplier', 'Supplier', '供应商']);
    const datasheetUrl = readUrl(searchItem, detail, [
        'datasheet',
        'datasheetUrl',
        'Datasheet URL',
        'Datasheet Link',
        'Data Sheet',
        '数据手册',
        '规格书',
    ]);
    const description = typeof searchItem.description === 'string'
        ? searchItem.description
        : typeof detail?.description === 'string'
            ? detail.description
            : null;

    return {
        device_uuid: deviceUuid,
        library_uuid: libraryUuid,
        source,
        source_coverage: sourceCoverage,
        name: readString(searchItem, detail, ['name']) ?? 'Unnamed component',
        description,
        classification: readClassification(searchItem, detail),
        manufacturer,
        manufacturer_part_number: manufacturerPartNumber,
        supplier,
        lcsc_part_number: partNumber,
        symbol,
        footprint,
        model_3d: model3d,
        image_uuids: readImageUuids(searchItem, detail),
        sub_part_names: readSubPartNames(detail),
        jlcpcb_assembly: {
            status: assemblyStatus,
            part_class: partClass,
            stock: jlcStock,
            unit_price: jlcPrice,
            currency: jlcPrice === null ? null : 'USD',
        },
        lcsc: {
            part_number: partNumber,
            product_url: partNumber ? `https://www.lcsc.com/product-detail/${partNumber}.html` : null,
            stock: lcscStock,
            unit_price: lcscPrice,
            currency: lcscPrice === null ? null : 'USD',
        },
        datasheet_url: datasheetUrl,
        raw_properties: collectRawProperties(searchItem, detail),
        retrieved_at: new Date().toISOString(),
    };
}

async function resolveLibraryUuid(scope: ComponentLibraryScope, explicitLibraryUuid?: string) {
    if (explicitLibraryUuid?.trim()) return explicitLibraryUuid.trim();

    const libraryUuid = scope === 'personal'
        ? await eda.lib_LibrariesList.getPersonalLibraryUuid()
        : scope === 'project'
            ? await eda.lib_LibrariesList.getProjectLibraryUuid()
            : scope === 'favorite'
                ? await eda.lib_LibrariesList.getFavoriteLibraryUuid()
                : await eda.lib_LibrariesList.getSystemLibraryUuid();

    if (!libraryUuid) throw new Error(`EasyEDA ${scope} library is not available in the current workspace.`);
    return libraryUuid;
}

function hasLcscIdentity(component: EasyEdaLibraryComponent) {
    return Boolean(component.lcsc_part_number)
        || normalizeKey(component.supplier ?? '').includes('lcsc')
        || normalizeKey(component.supplier ?? '').includes('立创');
}

function hasRequestedStock(component: EasyEdaLibraryComponent, source: ComponentLibrarySource, assemblyFilter: JlcpcbAssemblyFilter) {
    if (assemblyFilter === 'required') return (component.jlcpcb_assembly.stock ?? 0) > 0;
    if (source === 'lcsc') return (component.lcsc.stock ?? 0) > 0;
    return Math.max(component.lcsc.stock ?? 0, component.jlcpcb_assembly.stock ?? 0) > 0;
}

function matchesCategory(component: EasyEdaLibraryComponent, category?: string) {
    if (!category?.trim()) return true;
    const needle = normalizeKey(category);
    return [component.name, component.description ?? '', ...component.classification]
        .some(value => normalizeKey(value).includes(needle));
}

function componentRank(component: EasyEdaLibraryComponent) {
    const assembly = component.jlcpcb_assembly.status === 'supported' ? 2 : component.jlcpcb_assembly.status === 'unknown' ? 1 : 0;
    const stock = Math.max(component.jlcpcb_assembly.stock ?? 0, component.lcsc.stock ?? 0);
    return { assembly, stock };
}

export async function searchEasyEdaLibrary(input: SearchEasyEdaLibraryInput): Promise<EasyEdaLibrarySearchResult> {
    const query = input.query?.trim();
    if (!query) throw new Error('Search query is required.');

    const source = input.source ?? 'easyeda';
    const libraryScope = input.library_scope ?? 'system';
    const libraryUuid = await resolveLibraryUuid(libraryScope, input.library_uuid);
    const assemblyFilter = input.jlcpcb_assembly ?? 'any';
    const partClassFilter = input.jlcpcb_part_class ?? 'any';
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 20)));
    const requestedResultCount = page * limit;
    const isExactLcscQuery = /^C\d+$/i.test(query);
    const sourceCoverage: ComponentLibrarySourceCoverage = source === 'lcsc' && !isExactLcscQuery ? 'partial' : 'full';
    const components: EasyEdaLibraryComponent[] = [];
    const seen = new Set<string>();
    let scannedApiPages = 0;
    let mayHaveMoreApiResults = false;

    const accept = (rawItem: unknown) => {
        const component = normalizeComponent(rawItem, source, sourceCoverage, libraryUuid);
        if (!component.device_uuid) return;
        if (source === 'lcsc' && !hasLcscIdentity(component)) return;
        if (assemblyFilter === 'required' && component.jlcpcb_assembly.status !== 'supported') return;
        if (partClassFilter !== 'any' && component.jlcpcb_assembly.part_class !== partClassFilter) return;
        if (input.in_stock_only && !hasRequestedStock(component, source, assemblyFilter)) return;
        if (!matchesCategory(component, input.category)) return;

        const key = `${component.library_uuid}:${component.device_uuid}`;
        if (seen.has(key)) return;
        seen.add(key);
        components.push(component);
    };

    if (source === 'lcsc' && isExactLcscQuery) {
        const results = await withTimeout(
            eda.lib_Device.getByLcscIds([query.toUpperCase()], libraryUuid, true),
            LIBRARY_OPERATION_TIMEOUT_MS,
            'EasyEDA LCSC lookup timed out.',
        );
        scannedApiPages = 1;
        for (const result of results ?? []) accept(result);
    } else {
        for (let apiPage = 1; apiPage <= MAX_API_PAGES; apiPage++) {
            const results = await withTimeout(
                eda.lib_Device.search(query, libraryUuid, undefined, undefined, API_PAGE_SIZE, apiPage),
                LIBRARY_OPERATION_TIMEOUT_MS,
                'EasyEDA library search timed out.',
            );
            scannedApiPages++;
            for (const result of results ?? []) accept(result);

            mayHaveMoreApiResults = (results?.length ?? 0) >= API_PAGE_SIZE;
            if (!mayHaveMoreApiResults || components.length >= requestedResultCount) break;
        }
    }

    if (assemblyFilter === 'preferred') {
        components.sort((left, right) => {
            const a = componentRank(left);
            const b = componentRank(right);
            return b.assembly - a.assembly || b.stock - a.stock;
        });
    }

    const start = (page - 1) * limit;
    const results = components.slice(start, start + limit);
    const hasMore = components.length > start + limit || mayHaveMoreApiResults;
    const notes: string[] = [];

    if (sourceCoverage === 'partial') {
        notes.push('Free-text LCSC coverage is partial: the public EasyEDA extension API does not expose the separate LCSC Electronics search engine. Results are EasyEDA library matches that contain an LCSC identity.');
    }
    if (assemblyFilter !== 'any') {
        notes.push('JLCPCB assembly status is derived from the runtime library properties. Missing assembly fields are reported as unknown, not unsupported.');
    }
    if (input.in_stock_only) {
        notes.push('Stock is a point-in-time value and may change before ordering.');
    }
    if (mayHaveMoreApiResults && scannedApiPages >= MAX_API_PAGES) {
        notes.push(`Search scanning stopped after ${MAX_API_PAGES} EasyEDA API pages.`);
    }

    return {
        query,
        source,
        source_coverage: sourceCoverage,
        library_scope: libraryScope,
        library_uuid: libraryUuid,
        page,
        limit,
        scanned_api_pages: scannedApiPages,
        has_more: hasMore,
        results,
        notes,
    };
}

export async function getEasyEdaComponentDetails(input: GetEasyEdaComponentDetailsInput) {
    const deviceUuid = input.device_uuid?.trim();
    const libraryUuid = input.library_uuid?.trim();
    if (!deviceUuid || !libraryUuid) throw new Error('Both device_uuid and library_uuid are required.');

    const detail = await withTimeout(
        eda.lib_Device.get(deviceUuid, libraryUuid),
        LIBRARY_OPERATION_TIMEOUT_MS,
        'EasyEDA component detail lookup timed out.',
    );
    if (!detail) throw new Error(`EasyEDA component not found: ${deviceUuid}`);

    let searchItem: ILIB_DeviceSearchItem | undefined;
    if (detail.name) {
        try {
            const searchResults = await withTimeout(
                eda.lib_Device.search(detail.name, libraryUuid, undefined, undefined, API_PAGE_SIZE, 1),
                LIBRARY_OPERATION_TIMEOUT_MS,
                'EasyEDA component metadata lookup timed out.',
            );
            searchItem = searchResults.find(result => result.uuid === deviceUuid);
        } catch {
            searchItem = undefined;
        }
    }

    const source = input.source ?? 'easyeda';
    const sourceCoverage: ComponentLibrarySourceCoverage = source === 'lcsc' && !lcscPartNumber(asRecord(searchItem), asRecord(detail))
        ? 'partial'
        : 'full';
    return normalizeComponent(searchItem ?? detail, source, sourceCoverage, libraryUuid, detail);
}

export async function placeEasyEdaComponent(input: PlaceEasyEdaComponentInput) {
    const deviceUuid = input.device_uuid?.trim();
    const libraryUuid = input.library_uuid?.trim();
    const subPartName = input.sub_part_name?.trim() || undefined;
    if (!deviceUuid || !libraryUuid) throw new Error('Both device_uuid and library_uuid are required.');

    const currentDocument = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (!currentDocument || currentDocument.documentType !== EDMT_EditorDocumentType.SCHEMATIC_PAGE) {
        throw new Error('Open the target EasyEDA schematic page before placing a library component.');
    }

    const detail = await withTimeout(
        eda.lib_Device.get(deviceUuid, libraryUuid),
        LIBRARY_OPERATION_TIMEOUT_MS,
        'EasyEDA component validation timed out.',
    );
    if (!detail) throw new Error(`EasyEDA component not found: ${deviceUuid}`);

    const rawSubPartNames: unknown = detail.subPartNames;
    const subPartNames = Array.isArray(rawSubPartNames)
        ? rawSubPartNames.filter((value): value is string => typeof value === 'string')
        : [];
    if (subPartName && subPartNames.length && !subPartNames.includes(subPartName)) {
        throw new Error(`Unknown sub_part_name "${subPartName}". Available sub-parts: ${subPartNames.join(', ')}`);
    }
    if (!subPartName && subPartNames.length > 1) {
        throw new Error(`This is a multi-part component. Choose sub_part_name from: ${subPartNames.join(', ')}`);
    }

    const selectedSubPart = subPartName ?? (subPartNames.length === 1 ? subPartNames[0] : undefined);
    const ready = await withTimeout(
        eda.sch_PrimitiveComponent.placeComponentWithMouse({
            libraryUuid,
            uuid: deviceUuid,
        }, selectedSubPart),
        LIBRARY_OPERATION_TIMEOUT_MS,
        'EasyEDA cursor placement timed out.',
    );
    if (!ready) throw new Error(`EasyEDA could not prepare component for placement: ${deviceUuid}`);

    return {
        ready_for_user_placement: true,
        device_uuid: deviceUuid,
        library_uuid: libraryUuid,
        sub_part_name: selectedSubPart ?? null,
        message: 'The selected component is attached to the EasyEDA cursor. Click the schematic canvas to place it.',
        placement_confirmation: 'EasyEDA confirms cursor attachment only; the MCP command cannot detect the later user click.',
    };
}
