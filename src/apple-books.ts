import { setTimeout as sleep } from 'node:timers/promises';

export type BookFormat = 'ebook' | 'audiobook';
export type BookSort = 'relevance' | 'price-low-to-high' | 'release-newest';

export interface ListedPrice {
  amount: number;
  currency: string;
  minorUnits: number;
}

export interface AppleBook {
  id: string;
  title: string;
  author: string;
  format: BookFormat;
  coverUrl: string | null;
  sourceArtworkUrl: string | null;
  description: string | null;
  genres: string[];
  listedPrice: ListedPrice | null;
  releaseDate: string | null;
  durationMilliseconds: number | null;
  marketplaceUrl: string | null;
  source: 'Apple Books / iTunes Search API';
  retrievedAt: string;
}

export interface AppleSearchPage {
  books: AppleBook[];
  resultCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  format: BookFormat;
  country: string;
}

export interface BookSearchFilters {
  minPrice?: number;
  maxPrice?: number;
  freeOnly?: boolean;
  yearAfter?: number;
  genre?: string;
  within?: string;
  sort?: BookSort;
}

export type AppleBooksErrorCode =
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'malformed_response'
  | 'timeout'
  | 'invalid_product';

export class AppleBooksError extends Error {
  readonly code: AppleBooksErrorCode;
  readonly status?: number;

  constructor(code: AppleBooksErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'AppleBooksError';
    this.code = code;
    this.status = status;
  }
}

const APPLE_API_BASE = 'https://itunes.apple.com';
const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_CACHE_ENTRIES = 120;
const responseCache = new Map<string, { expiresAt: number; value: unknown; retrievedAt: string }>();
const inFlight = new Map<string, Promise<{ value: unknown; retrievedAt: string }>>();

function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

function isSupportedCurrency(currency: string): boolean {
  if (!/^[A-Z]{3}$/.test(currency)) return false;
  try {
    return Intl.supportedValuesOf('currency').includes(currency);
  } catch {
    return false;
  }
}

export function toMinorUnits(amount: number, currency: string): number | null {
  if (!Number.isFinite(amount) || amount < 0 || !isSupportedCurrency(currency)) return null;
  const digits = currencyDigits(currency);
  const result = Math.round(amount * 10 ** digits);
  return Number.isSafeInteger(result) ? result : null;
}

export function formatMinorUnits(minorUnits: number, currency: string, locale = 'en-US'): string {
  const digits = currencyDigits(currency);
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(
    minorUnits / 10 ** digits,
  );
}

function safeText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/<\s*br\s*\/?\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return text.length ? text.slice(0, 4_000) : null;
}

function validArtworkUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      (url.hostname !== 'mzstatic.com' && !url.hostname.endsWith('.mzstatic.com'))
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function coverSizeUrl(sourceArtworkUrl: string | null): string | null {
  if (!sourceArtworkUrl) return null;
  try {
    const url = new URL(sourceArtworkUrl);
    url.pathname = url.pathname.replace(/\/\d+x\d+bb\.(jpg|jpeg|png)$/i, '/600x900bb.$1');
    return url.toString();
  } catch {
    return null;
  }
}

function appleMarketplaceUrl(value: unknown, id: string): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'books.apple.com' ||
      !url.pathname.toLowerCase().includes(`/id${id}`)
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function listedPrice(value: unknown, currencyValue: unknown): ListedPrice | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    typeof currencyValue !== 'string'
  ) {
    return null;
  }
  const currency = currencyValue.toUpperCase();
  const minorUnits = toMinorUnits(value, currency);
  return minorUnits === null ? null : { amount: value, currency, minorUnits };
}

function genresOf(raw: Record<string, unknown>): string[] {
  const source = Array.isArray(raw.genres)
    ? raw.genres
    : typeof raw.primaryGenreName === 'string'
      ? [raw.primaryGenreName]
      : [];
  return [...new Set(source.filter((genre): genre is string => typeof genre === 'string')
    .map((genre) => genre.trim())
    .filter(Boolean))].slice(0, 12);
}

function validDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function positiveDuration(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function normalizeAppleBook(
  rawValue: unknown,
  format: BookFormat,
  retrievedAt = new Date().toISOString(),
): AppleBook | null {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) return null;
  const raw = rawValue as Record<string, unknown>;
  const idValue = format === 'ebook' ? raw.trackId : raw.collectionId;
  const id = typeof idValue === 'number' && Number.isSafeInteger(idValue) && idValue > 0
    ? String(idValue)
    : '';
  const title = safeText(format === 'ebook' ? raw.trackName : raw.collectionName);
  const author = safeText(raw.artistName);
  const kind = raw.kind;
  if (!id || !title || !author || (kind !== undefined && kind !== format)) return null;

  const sourceArtworkUrl = validArtworkUrl(raw.artworkUrl100 ?? raw.artworkUrl60);
  return {
    id,
    title,
    author,
    format,
    coverUrl: coverSizeUrl(sourceArtworkUrl),
    sourceArtworkUrl,
    description: safeText(raw.description),
    genres: genresOf(raw),
    listedPrice: listedPrice(format === 'ebook' ? raw.price : raw.collectionPrice, raw.currency),
    releaseDate: validDate(raw.releaseDate),
    // Apple Search/Lookup responses observed for audiobooks do not include a duration field.
    // Preserve one if a future response supplies it; otherwise leave it explicitly unavailable.
    durationMilliseconds: format === 'audiobook' ? positiveDuration(raw.trackTimeMillis) : null,
    marketplaceUrl: appleMarketplaceUrl(
      format === 'ebook' ? raw.trackViewUrl : raw.collectionViewUrl,
      id,
    ),
    source: 'Apple Books / iTunes Search API',
    retrievedAt,
  };
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export class AppleBooksClient {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async search(input: {
    term: string;
    format: BookFormat;
    country: string;
    limit: number;
    offset: number;
    signal?: AbortSignal;
  }): Promise<AppleSearchPage> {
    const url = new URL('/search', APPLE_API_BASE);
    url.searchParams.set('term', input.term);
    url.searchParams.set('entity', input.format);
    url.searchParams.set('country', input.country.toLowerCase());
    url.searchParams.set('limit', String(input.limit));
    url.searchParams.set('offset', String(input.offset));
    const response = await this.#request(url, input.signal);
    if (!plainObject(response.value) || !Array.isArray(response.value.results)) {
      throw new AppleBooksError('malformed_response', 'Apple Books returned an invalid search response.');
    }
    const total = response.value.resultCount;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) {
      throw new AppleBooksError('malformed_response', 'Apple Books returned an invalid result count.');
    }
    const books = response.value.results
      .map((raw) => normalizeAppleBook(raw, input.format, response.retrievedAt))
      .filter((book): book is AppleBook => book !== null);
    return {
      books,
      resultCount: Math.floor(total),
      offset: input.offset,
      limit: input.limit,
      hasMore: input.offset + response.value.results.length < total,
      format: input.format,
      country: input.country.toUpperCase(),
    };
  }

  async lookup(input: {
    id: string;
    format: BookFormat;
    country: string;
    signal?: AbortSignal;
  }): Promise<AppleBook | null> {
    const url = new URL('/lookup', APPLE_API_BASE);
    url.searchParams.set('id', input.id);
    url.searchParams.set('country', input.country.toLowerCase());
    const response = await this.#request(url, input.signal);
    if (!plainObject(response.value) || !Array.isArray(response.value.results)) {
      throw new AppleBooksError('malformed_response', 'Apple Books returned an invalid product response.');
    }
    for (const raw of response.value.results) {
      const book = normalizeAppleBook(raw, input.format, response.retrievedAt);
      if (book?.id === input.id) return book;
    }
    return null;
  }

  async #request(
    url: URL,
    signal?: AbortSignal,
  ): Promise<{ value: unknown; retrievedAt: string }> {
    if (url.origin !== APPLE_API_BASE || !['/search', '/lookup'].includes(url.pathname)) {
      throw new AppleBooksError('upstream_unavailable', 'Only the Apple Books API is supported.');
    }
    const key = url.toString();
    const cached = responseCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return { value: cached.value, retrievedAt: cached.retrievedAt };
    }
    const existing = inFlight.get(key);
    if (existing) return existing;

    const pending = this.#fetchWithRetry(url, signal);
    inFlight.set(key, pending);
    try {
      const result = await pending;
      responseCache.set(key, {
        expiresAt: Date.now() + CACHE_TTL_MS,
        value: result.value,
        retrievedAt: result.retrievedAt,
      });
      while (responseCache.size > MAX_CACHE_ENTRIES) {
        const first = responseCache.keys().next().value;
        if (first === undefined) break;
        responseCache.delete(first);
      }
      return result;
    } finally {
      inFlight.delete(key);
    }
  }

  async #fetchWithRetry(url: URL, parentSignal?: AbortSignal): Promise<{ value: unknown; retrievedAt: string }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const timeout = AbortSignal.timeout(this.#timeoutMs);
        const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
        const response = await this.#fetch(url, {
          headers: { Accept: 'application/json' },
          signal,
        });
        if (response.status === 429) {
          throw new AppleBooksError('rate_limited', 'Apple Books is rate-limiting requests.', 429);
        }
        if (response.status === 403) {
          throw new AppleBooksError('rate_limited', 'Apple Books temporarily refused this request.', 403);
        }
        if (!response.ok) {
          if (response.status >= 500 && attempt === 0) {
            await sleep(200);
            continue;
          }
          throw new AppleBooksError('upstream_unavailable', 'Apple Books could not complete the request.', response.status);
        }
        let value: unknown;
        try {
          value = await response.json();
        } catch {
          throw new AppleBooksError('malformed_response', 'Apple Books returned unreadable data.', response.status);
        }
        return { value, retrievedAt: new Date().toISOString() };
      } catch (error) {
        if (error instanceof AppleBooksError) {
          if (error.code === 'rate_limited' || error.code === 'malformed_response') throw error;
          if (attempt === 1) throw error;
        } else if (signalAborted(error)) {
          if (parentSignal?.aborted) throw error;
          if (attempt === 1) throw new AppleBooksError('timeout', 'The Apple Books request timed out.');
        } else if (attempt === 1) {
          throw new AppleBooksError('upstream_unavailable', 'Apple Books is temporarily unavailable.');
        }
        await sleep(200);
      }
    }
    throw new AppleBooksError('upstream_unavailable', 'Apple Books is temporarily unavailable.');
  }
}

function signalAborted(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function filterAndSortBooks(
  books: AppleBook[],
  filters: BookSearchFilters,
  currency: string,
): AppleBook[] {
  const targetCurrency = currency.toUpperCase();
  let result = books.map((book, index) => ({ book, index }));
  if (filters.minPrice !== undefined) {
    const minimum = toMinorUnits(filters.minPrice, targetCurrency);
    result = result.filter(({ book }) => book.listedPrice?.currency === targetCurrency && book.listedPrice.minorUnits >= (minimum ?? Infinity));
  }
  if (filters.maxPrice !== undefined) {
    const maximum = toMinorUnits(filters.maxPrice, targetCurrency);
    result = result.filter(({ book }) => book.listedPrice?.currency === targetCurrency && book.listedPrice.minorUnits <= (maximum ?? -1));
  }
  if (filters.freeOnly) {
    result = result.filter(({ book }) => book.listedPrice?.currency === targetCurrency && book.listedPrice.minorUnits === 0);
  }
  if (filters.yearAfter !== undefined) {
    result = result.filter(({ book }) => book.releaseDate !== null && new Date(book.releaseDate).getUTCFullYear() > filters.yearAfter!);
  }
  if (filters.genre) {
    const query = filters.genre.toLocaleLowerCase();
    result = result.filter(({ book }) => book.genres.some((genre) => genre.toLocaleLowerCase().includes(query)));
  }
  if (filters.within) {
    const query = filters.within.trim().toLocaleLowerCase();
    result = result.filter(({ book }) => `${book.title} ${book.author} ${book.description ?? ''} ${book.genres.join(' ')}`.toLocaleLowerCase().includes(query));
  }
  if (filters.sort === 'price-low-to-high') {
    result.sort((a, b) => {
      const priceA = a.book.listedPrice?.currency === targetCurrency ? a.book.listedPrice.minorUnits : Number.POSITIVE_INFINITY;
      const priceB = b.book.listedPrice?.currency === targetCurrency ? b.book.listedPrice.minorUnits : Number.POSITIVE_INFINITY;
      return priceA - priceB || a.index - b.index;
    });
  } else if (filters.sort === 'release-newest') {
    result.sort((a, b) => (b.book.releaseDate ?? '').localeCompare(a.book.releaseDate ?? '') || a.index - b.index);
  }
  return result.map(({ book }) => book);
}

export function uniqueBooks(books: AppleBook[]): AppleBook[] {
  const seen = new Set<string>();
  return books.filter((book) => {
    const key = `${book.format}:${book.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface BudgetSelection {
  books: AppleBook[];
  budgetMinorUnits: number;
  totalMinorUnits: number;
  remainingMinorUnits: number;
  currency: string;
  skipped: { missingPrice: number; currencyMismatch: number; overBudget: number; duplicates: number };
}

export function selectBudgetBooks(
  topicGroups: AppleBook[][],
  budgetMinorUnits: number,
  currency: string,
  maxItems = 6,
): BudgetSelection {
  const normalizedCurrency = currency.toUpperCase();
  const candidatesByTopic = topicGroups.map((group) => uniqueBooks(group));
  const candidateCount = candidatesByTopic.reduce((total, group) => total + group.length, 0);
  const seenIds = new Set<string>();
  const selected: AppleBook[] = [];
  let totalMinorUnits = 0;
  const skipped = { missingPrice: 0, currencyMismatch: 0, overBudget: 0, duplicates: 0 };

  // First take one API-ranked, affordable option per topic where possible, preferring
  // lower listed prices among that topic's returned candidates so coverage is not lost.
  const perTopic = candidatesByTopic.map((group) => [...group].sort((a, b) => {
    const pa = a.listedPrice?.currency === normalizedCurrency ? a.listedPrice.minorUnits : Number.POSITIVE_INFINITY;
    const pb = b.listedPrice?.currency === normalizedCurrency ? b.listedPrice.minorUnits : Number.POSITIVE_INFINITY;
    return pa - pb;
  }));
  const consider = (book: AppleBook): boolean => {
    const key = `${book.format}:${book.id}`;
    if (seenIds.has(key)) {
      skipped.duplicates += 1;
      return false;
    }
    seenIds.add(key);
    if (!book.listedPrice) {
      skipped.missingPrice += 1;
      return false;
    }
    if (book.listedPrice.currency !== normalizedCurrency) {
      skipped.currencyMismatch += 1;
      return false;
    }
    if (totalMinorUnits + book.listedPrice.minorUnits > budgetMinorUnits) {
      skipped.overBudget += 1;
      return false;
    }
    selected.push(book);
    totalMinorUnits += book.listedPrice.minorUnits;
    return true;
  };

  for (const group of perTopic) {
    if (selected.length >= maxItems) break;
    for (const book of group) {
      const before = selected.length;
      consider(book);
      if (selected.length > before) break;
    }
  }
  for (const group of candidatesByTopic) {
    for (const book of group) {
      if (selected.length >= maxItems) break;
      consider(book);
    }
    if (selected.length >= maxItems) break;
  }

  // A zero-priced result is valid; a missing price is counted and never treated as zero.
  if (candidateCount === 0) skipped.missingPrice = 0;
  return {
    books: selected,
    budgetMinorUnits,
    totalMinorUnits,
    remainingMinorUnits: budgetMinorUnits - totalMinorUnits,
    currency: normalizedCurrency,
    skipped,
  };
}

export function replaceBudgetBook(
  selection: BudgetSelection,
  targetBook: Pick<AppleBook, 'id' | 'format'>,
  replacement: AppleBook,
): { ok: true; selection: BudgetSelection; replacedBookId: string; replacedBookFormat: BookFormat } | { ok: false; reason: string } {
  const target = selection.books.find((book) => book.id === targetBook.id && book.format === targetBook.format);
  if (!target) return { ok: false, reason: 'The selected book is not in this reading list.' };
  if (selection.books.some((book) => book.id === replacement.id && book.format === replacement.format)) {
    return { ok: false, reason: 'The replacement is already in this reading list.' };
  }
  if (!replacement.listedPrice) return { ok: false, reason: 'The replacement has no verified listed price.' };
  if (replacement.listedPrice.currency !== selection.currency) {
    return { ok: false, reason: 'The replacement price uses a different currency.' };
  }
  const priorPrice = target.listedPrice;
  if (!priorPrice || priorPrice.currency !== selection.currency) {
    return { ok: false, reason: 'The selected book has no comparable verified price.' };
  }
  const totalMinorUnits = selection.totalMinorUnits - priorPrice.minorUnits + replacement.listedPrice.minorUnits;
  if (totalMinorUnits > selection.budgetMinorUnits) {
    return { ok: false, reason: 'The replacement would exceed the reading-list budget.' };
  }
  const books = selection.books.map((book) => book.id === target.id && book.format === target.format ? replacement : book);
  return {
    ok: true,
    replacedBookId: target.id,
    replacedBookFormat: target.format,
    selection: {
      ...selection,
      books,
      totalMinorUnits,
      remainingMinorUnits: selection.budgetMinorUnits - totalMinorUnits,
    },
  };
}

export function compareVerifiedBooks(books: AppleBook[], currency: string) {
  const targetCurrency = currency.toUpperCase();
  const priced = books.filter((book) => book.listedPrice?.currency === targetCurrency);
  let lowestMinorUnits = Number.POSITIVE_INFINITY;
  const lowestPriceRefs: Array<{ id: string; format: BookFormat }> = [];
  for (const book of priced) {
    const price = book.listedPrice?.minorUnits;
    if (price === undefined) continue;
    if (price < lowestMinorUnits) {
      lowestMinorUnits = price;
      lowestPriceRefs.splice(0, lowestPriceRefs.length, { id: book.id, format: book.format });
    } else if (price === lowestMinorUnits) {
      lowestPriceRefs.push({ id: book.id, format: book.format });
    }
  }
  const uniqueLowestPriceRefs = [...new Map(lowestPriceRefs.map((ref) => [`${ref.format}:${ref.id}`, ref])).values()];
  const amounts = priced.map((book) => book.listedPrice!.minorUnits);
  return {
    books,
    currency: targetCurrency,
    lowestPriceRefs: uniqueLowestPriceRefs,
    priceDifferenceMinorUnits: amounts.length > 1 ? Math.max(...amounts) - Math.min(...amounts) : null,
    comparedAt: new Date().toISOString(),
  };
}

export const appleBooksClient = new AppleBooksClient();
