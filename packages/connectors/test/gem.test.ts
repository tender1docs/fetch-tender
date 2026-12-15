import { describe, expect, it } from 'vitest';
import { getConnector, KNOWN_SITES } from '../src/index';
import { documentRefs, parseGemDate, parseSearch, toDetails } from '../src/gem/parse';

// Made up from the fields GeM's page script reads; not a captured reply.
const reply = JSON.stringify({
  code: 200,
  response: { response: { numFound: 1, start: 0, docs: [{
    b_id: [123], b_bid_number: ['GEM/2026/B/1'], b_category_name: ['Toor Dal'], b_total_quantity: [50],
    b_bid_type: [1], b_eval_type: [0], ba_official_details_minName: ['Ministry of Defence'],
    ba_official_details_deptName: ['Department of Military Affairs'],
    final_start_date_sort: ['2026-12-01T10:00:00Z'], final_end_date_sort: ['2026-12-10T13:00:00Z'],
  }] } },
});

describe('gem connector', () => {
  it('is registered, and off until checked', () => {
    expect(KNOWN_SITES.find((s) => s.key === 'gem')).toMatchObject({ connectorId: 'gem-bidplus', enabled: false });
    expect(() => getConnector('gem-bidplus')).not.toThrow();
  });

  it('reads times as Indian time', () => {
    expect(parseGemDate(['2026-12-10T13:00:00Z'])?.toISOString()).toBe('2026-12-10T07:30:00.000Z');
    expect(parseGemDate('soon')).toBeNull();
  });

  it('reads a search result into a tender, its details and its document', () => {
    const [bid] = parseSearch(reply).listings;
    expect(bid).toMatchObject({
      externalId: 'GEM/2026/B/1', title: 'Toor Dal', department: 'Ministry of Defence, Department of Military Affairs',
    });
    expect(toDetails(bid!.sourceRef!).fields.map((f) => f.value)).toContain('50');
    expect(documentRefs(bid!.sourceRef!, bid!.externalId)[0]).toMatchObject({
      fileName: 'GEM-2026-B-1.pdf', download: { path: 'showbidDocument/123' },
    });
  });

  it('refuses a bot check page instead of reading it as no bids', () => {
    expect(() => parseSearch('<html>What code is in the image?</html>')).toThrow('bot check');
  });

  it('treats GeM 404 No data found JSON as zero results', () => {
    expect(parseSearch(JSON.stringify({ status: 0, code: 404, message: 'No data found' }))).toEqual({
      total: 0, rows: 0, listings: [],
    });
    expect(() => parseSearch(JSON.stringify({ status: 0, code: 404, message: 'Other' }))).toThrow('unexpected form');
  });

  it('will not search without keywords', async () => {
    const session = getConnector('gem-bidplus').open({ key: 'gem', baseUrl: 'https://example.invalid/', connectorId: 'gem-bidplus' });
    await expect(session.list('current')).rejects.toThrow('keyword');
  });
});
