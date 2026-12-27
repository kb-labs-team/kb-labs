import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import {
  buildLibreOfficeArgs,
  LIBREOFFICE_TIMEOUT_MS,
  validateOfficeDocumentBytes,
} from '../../src/rest/handlers/convert-handler.js';

describe('viewer convert-handler office validation', () => {
  // case: S-381.6
  it('rejects non-office extensions', () => {
    for (const ext of ['.html', '.svg', '.xml', '.md', '.txt']) {
      expect(() => validateOfficeDocumentBytes(ext, Buffer.from('<html></html>'))).toThrow(
        /Only \.doc and \.docx/i,
      );
    }
  });

  // case: S-381.6
  it('rejects spoofed .doc and .docx magic bytes', () => {
    expect(() => validateOfficeDocumentBytes('.doc', Buffer.from('not-an-ole-file'))).toThrow(
      /Invalid \.doc file header/i,
    );
    expect(() => validateOfficeDocumentBytes('.docx', Buffer.from('<html>not-a-zip</html>'))).toThrow(
      /Invalid \.docx file header/i,
    );
  });

  // case: S-381.6
  it('rejects .docx archives with TargetMode=External relationships or XML entities', () => {
    const externalRel = zipSync({
      'word/_rels/document.xml.rels': strToU8(
        '<Relationships><Relationship Id="rId1" Target="http://169.254.169.254/latest/meta-data" TargetMode="External"/></Relationships>',
      ),
    });
    expect(() => validateOfficeDocumentBytes('.docx', Buffer.from(externalRel))).toThrow(
      /external links or unsafe XML entities/i,
    );

    const xxeRel = zipSync({
      '_rels/.rels': strToU8('<!DOCTYPE x [<!ENTITY lol "file:///etc/passwd">]><Relationships/>'),
    });
    expect(() => validateOfficeDocumentBytes('.docx', Buffer.from(xxeRel))).toThrow(
      /external links or unsafe XML entities/i,
    );
  });

  it('rejects .docx .xml entries containing DOCTYPE, xi:include, field instructions, or numeric-entity obfuscated payloads', () => {
    const payloads = [
      { name: 'word/document.xml', body: '<!DOCTYPE doc><w:document/>' },
      { name: 'word/document.xml', body: '<w:document><xi:include href="file:///etc/passwd"/></w:document>' },
      { name: 'word/document.xml', body: '<w:instrText>INCLUDETEXT "https://evil.example/a.docx"</w:instrText>' },
      { name: 'word/document.xml', body: '<w:instrText>INCLUDEPICTURE "https://evil.example/p.png"</w:instrText>' },
      { name: 'word/document.xml', body: '<w:instrText>DDEAUTO cmd "/c calc"</w:instrText>' },
      { name: 'word/document.xml', body: '<w:instrText>&#x49;&#x4e;&#x43;&#x4c;&#x55;&#x44;&#x45;TEXT "http://evil"</w:instrText>' },
      { name: 'word/_rels/document.xml.rels', body: '<Relationships><Relationship TargetMode=&#34;External&#34; Target="http://evil"/></Relationships>' },
    ];
    for (const payload of payloads) {
      const archive = zipSync({ [payload.name]: strToU8(payload.body) });
      expect(() => validateOfficeDocumentBytes('.docx', Buffer.from(archive))).toThrow(
        /external links or unsafe XML entities/i,
      );
    }
  });

  // case: S-381.6
  it('accepts valid OLE .doc headers and clean .docx archives', () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    expect(() => validateOfficeDocumentBytes('.doc', ole)).not.toThrow();

    const cleanDocx = zipSync({
      '_rels/.rels': strToU8(
        '<Relationships><Relationship Id="rId1" Target="word/document.xml"/></Relationships>',
      ),
      'word/document.xml': strToU8('<document/>'),
    });
    expect(() => validateOfficeDocumentBytes('.docx', Buffer.from(cleanDocx))).not.toThrow();
  });

  // audit: F-PL-03
  it('builds hardened LibreOffice invocation flags with isolated UserInstallation and bounded timeout', () => {
    const args = buildLibreOfficeArgs('/tmp/kb-viewer test/profile-1', '/tmp/kb-viewer test', '/tmp/doc.docx');
    expect(args).toContain('--headless');
    expect(args).toContain('--norestore');
    expect(args).toContain('--nolockcheck');
    expect(args).toContain('--nodefault');
    expect(args).toContain('--nofirststartwizard');
    expect(args).toContain('--nologo');
    expect(args.some((arg) => arg.startsWith('-env:UserInstallation=file://'))).toBe(true);
    expect(args).toContain('-env:UserInstallation=file:///tmp/kb-viewer%20test/profile-1');
    expect(LIBREOFFICE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(LIBREOFFICE_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });

  // audit: F-PL-03
  it('rejects .docx archives with path traversal or high compression ratio bombs', () => {
    const traversal = zipSync({ '../evil.xml': strToU8('<a/>') });
    expect(() => validateOfficeDocumentBytes('.docx', Buffer.from(traversal))).toThrow(/unsafe path/i);

    const bomb = zipSync({ 'word/media/huge.bin': new Uint8Array(5 * 1024 * 1024) }, { level: 9 });
    expect(() => validateOfficeDocumentBytes('.docx', Buffer.from(bomb))).toThrow(/compression ratio/i);
  });
});
