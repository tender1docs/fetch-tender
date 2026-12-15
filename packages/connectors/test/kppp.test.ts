import { describe, expect, it } from 'vitest';
import { getConnector, KNOWN_SITES } from '../src/index';
import { parseDetails, parseDocuments, parseKpppDate, parseList } from '../src/kppp/parse';

describe('kppp connector', () => {
  it('registers kppp-karnataka in KNOWN_SITES', () => {
    const site = KNOWN_SITES.find((s) => s.key === 'ka');
    expect(site).toBeDefined();
    expect(site?.connectorId).toBe('kppp-karnataka');
    expect(() => getConnector('kppp-karnataka')).not.toThrow();
  });

  it('parses KPPP IST dates', () => {
    const d = parseKpppDate('02-12-2026 10:22:27');
    expect(d).toBeInstanceOf(Date);
    expect(d?.toISOString()).toBe('2026-12-02T04:52:27.000Z');
    expect(parseKpppDate('invalid')).toBeNull();
  });

  it('parses tender list rows', () => {
    const rows = [
      {
        id: 93865,
        tenderNumber: 'KSCHWFL/2026-27/SE0013/CALL-2',
        title: 'e-tender notification for providing agency for State handloom expo-2026',
        category: 'SERVICES',
        categoryText: 'Services',
        ecv: 1400000.0,
        nitId: 93927,
        publishedDate: '02-12-2026 11:41:52',
        tenderClosureDate: '09-12-2026 16:00:00',
        deptName: 'Karnataka State Co-Operative Handloom Weavers Federation Limited',
      },
    ];
    const listings = parseList(rows, 'current');
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({
      externalId: 'KSCHWFL/2026-27/SE0013/CALL-2',
      listType: 'current',
      category: 'Services',
      estimatedValue: 1400000,
      sourceRef: { nitId: '93927', id: '93865', category: 'SERVICES' },
    });
  });

  it('parses tender details', () => {
    const details = parseDetails({
      noticeInvitingTenderDTO: {
        evaluationTypeText: 'Two Tender Document System(Two Cover)',
        tenderFee: '500.00',
        emd: '23200.00',
        contactPerson: 'Kavitha D',
      },
    });
    expect(details.fields.length).toBe(4);
    expect(details.facts.tenderFee).toBe('500.00');
  });

  it('parses tender documents', () => {
    const docs = parseDocuments(
      [
        {
          fileName: 'Technical bid doc - 378.pdf',
          uuid: '56a5c936-ec3b-4ac3-a19a-850f615ef316',
          documentType: 'Tender Document',
        },
      ],
      '65624',
      'GOODS',
    );
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      externalDocId: '56a5c936-ec3b-4ac3-a19a-850f615ef316',
      fileName: 'Technical bid doc - 378.pdf',
      download: {
        nitId: '65624',
        uuid: '56a5c936-ec3b-4ac3-a19a-850f615ef316',
        category: 'GOODS',
      },
    });
  });
});
