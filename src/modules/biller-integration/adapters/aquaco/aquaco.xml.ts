import { BillerResponseParseError } from '../../errors/biller-integration.errors.js';

export const SOAP_ENVELOPE_NAMESPACE =
  'http://schemas.xmlsoap.org/soap/envelope/';
export const AQUACO_SOAP_NAMESPACE = 'http://aquaco.eg/billing/soap';

export const AQUACO_SOAP_ACTIONS = {
  INQUIRE: `"${AQUACO_SOAP_NAMESPACE}/InquireWaterBill"`,
  PAY: `"${AQUACO_SOAP_NAMESPACE}/SubmitWaterPayment"`,
  REQUERY: `"${AQUACO_SOAP_NAMESPACE}/QueryPaymentStatus"`,
} as const;

export interface XmlElementNode {
  readonly name: string;
  readonly localName: string;
  readonly children: XmlElementNode[];
  readonly text: string;
}

export interface ParsedSoapFault {
  readonly faultCode: string | null;
  readonly faultString: string | null;
  readonly detailErrorCode: string | null;
}

export interface ParsedSoapEnvelope {
  readonly body: XmlElementNode;
  readonly fault: ParsedSoapFault | null;
  readonly firstPayloadElement: XmlElementNode | null;
}

export function escapeXml(value: string): string {
  // Reject NUL bytes disallowed by XML 1.0
  const cleaned = value.replace(/\0/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);/g, (_match, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function wrapSoapEnvelope(bodyXml: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<soap:Envelope xmlns:soap="${SOAP_ENVELOPE_NAMESPACE}" xmlns:aq="${AQUACO_SOAP_NAMESPACE}">`,
    '  <soap:Body>',
    bodyXml,
    '  </soap:Body>',
    '</soap:Envelope>',
  ].join('\n');
}

export function buildAquaCoInquirySoapRequest(
  subscriberAccountNo: string,
): string {
  return wrapSoapEnvelope(
    [
      '    <aq:InquireWaterBillRequest>',
      `      <aq:SubscriberAccountNo>${escapeXml(subscriberAccountNo)}</aq:SubscriberAccountNo>`,
      '    </aq:InquireWaterBillRequest>',
    ].join('\n'),
  );
}

export function buildAquaCoPaymentSoapRequest(params: {
  readonly paymentReference: string;
  readonly idempotencyKey: string;
  readonly customerIdentifier: string;
  readonly amount: string;
  readonly currency: string;
}): string {
  return wrapSoapEnvelope(
    [
      '    <aq:SubmitWaterPaymentRequest>',
      `      <aq:ExternalReference>${escapeXml(params.paymentReference)}</aq:ExternalReference>`,
      `      <aq:IdempotencyToken>${escapeXml(params.idempotencyKey)}</aq:IdempotencyToken>`,
      `      <aq:SubscriberAccountNo>${escapeXml(params.customerIdentifier)}</aq:SubscriberAccountNo>`,
      `      <aq:PaidAmountEGP>${escapeXml(params.amount)}</aq:PaidAmountEGP>`,
      `      <aq:CurrencyCode>${escapeXml(params.currency)}</aq:CurrencyCode>`,
      '    </aq:SubmitWaterPaymentRequest>',
    ].join('\n'),
  );
}

export function buildAquaCoRequerySoapRequest(
  paymentReference: string,
): string {
  return wrapSoapEnvelope(
    [
      '    <aq:QueryPaymentStatusRequest>',
      `      <aq:ExternalReference>${escapeXml(paymentReference)}</aq:ExternalReference>`,
      '    </aq:QueryPaymentStatusRequest>',
    ].join('\n'),
  );
}

function getLocalName(tagName: string): string {
  const colonIdx = tagName.indexOf(':');
  return colonIdx === -1 ? tagName : tagName.slice(colonIdx + 1);
}

interface MutableXmlNode {
  readonly name: string;
  readonly localName: string;
  readonly children: MutableXmlNode[];
  textParts: string[];
}

function findTagEnd(xml: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

const VALID_XML_NAME_REGEX = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/;

function freezeNode(node: MutableXmlNode): XmlElementNode {
  return {
    name: node.name,
    localName: node.localName,
    children: node.children.map(freezeNode),
    text: node.textParts.join(''),
  };
}

/**
 * Security-hardened, well-formed XML parser for AquaCo SOAP responses.
 * Rejects DTD/XXE declarations, malformed tags, unclosed/mismatched elements,
 * and non-XML payloads with `BillerResponseParseError`.
 */
export function parseXmlDocument(rawXml: string): XmlElementNode {
  const xml = rawXml.trim();
  if (xml.length === 0) {
    throw new BillerResponseParseError(
      'AquaCo returned an empty XML body',
      'AQUACO_MALFORMED_XML',
    );
  }

  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new BillerResponseParseError(
      'Disallowed XML DOCTYPE/ENTITY declaration in AquaCo response',
      'AQUACO_XML_DISALLOWED_DTD',
    );
  }

  const stack: MutableXmlNode[] = [];
  let root: MutableXmlNode | null = null;
  let cursor = 0;

  while (cursor < xml.length) {
    const ltIndex = xml.indexOf('<', cursor);
    if (ltIndex === -1) {
      const trailing = xml.slice(cursor);
      if (trailing.trim().length > 0) {
        throw new BillerResponseParseError(
          'Unexpected trailing text outside XML root element',
          'AQUACO_MALFORMED_XML',
        );
      }
      break;
    }

    if (ltIndex > cursor) {
      const textChunk = xml.slice(cursor, ltIndex);
      if (stack.length > 0) {
        stack[stack.length - 1]!.textParts.push(unescapeXml(textChunk));
      } else if (textChunk.trim().length > 0) {
        throw new BillerResponseParseError(
          'Unexpected text before XML root element',
          'AQUACO_MALFORMED_XML',
        );
      }
    }

    // XML Comment: <!-- ... -->
    if (xml.startsWith('<!--', ltIndex)) {
      const commentEnd = xml.indexOf('-->', ltIndex + 4);
      if (commentEnd === -1) {
        throw new BillerResponseParseError(
          'Unterminated XML comment',
          'AQUACO_MALFORMED_XML',
        );
      }
      cursor = commentEnd + 3;
      continue;
    }

    // CDATA section: <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', ltIndex)) {
      const cdataEnd = xml.indexOf(']]>', ltIndex + 9);
      if (cdataEnd === -1 || stack.length === 0) {
        throw new BillerResponseParseError(
          'Invalid or unterminated XML CDATA section',
          'AQUACO_MALFORMED_XML',
        );
      }
      stack[stack.length - 1]!.textParts.push(
        xml.slice(ltIndex + 9, cdataEnd),
      );
      cursor = cdataEnd + 3;
      continue;
    }

    // Processing instruction / XML declaration: <? ... ?>
    if (xml.startsWith('<?', ltIndex)) {
      const piEnd = xml.indexOf('?>', ltIndex + 2);
      if (piEnd === -1) {
        throw new BillerResponseParseError(
          'Unterminated XML processing instruction',
          'AQUACO_MALFORMED_XML',
        );
      }
      cursor = piEnd + 2;
      continue;
    }

    // Any other <! declaration is disallowed
    if (xml.startsWith('<!', ltIndex)) {
      throw new BillerResponseParseError(
        'Disallowed XML declaration in AquaCo response',
        'AQUACO_MALFORMED_XML',
      );
    }

    const gtIndex = findTagEnd(xml, ltIndex + 1);
    if (gtIndex === -1) {
      throw new BillerResponseParseError(
        'Unterminated XML tag',
        'AQUACO_MALFORMED_XML',
      );
    }

    const rawTagContent = xml.slice(ltIndex + 1, gtIndex).trim();
    cursor = gtIndex + 1;

    if (rawTagContent.length === 0) {
      throw new BillerResponseParseError('Empty XML tag', 'AQUACO_MALFORMED_XML');
    }

    // Closing tag: </Tag>
    if (rawTagContent.startsWith('/')) {
      const closingName = rawTagContent.slice(1).trim();
      if (stack.length === 0) {
        throw new BillerResponseParseError(
          `Unexpected closing tag </${closingName}>`,
          'AQUACO_MALFORMED_XML',
        );
      }
      const openNode = stack.pop()!;
      if (openNode.name !== closingName) {
        throw new BillerResponseParseError(
          `Mismatched XML closing tag </${closingName}> for <${openNode.name}>`,
          'AQUACO_MALFORMED_XML',
        );
      }
      continue;
    }

    // Opening or self-closing tag
    const selfClosing = rawTagContent.endsWith('/');
    const innerTag = selfClosing
      ? rawTagContent.slice(0, -1).trim()
      : rawTagContent;
    const nameMatch = /^([^\s/]+)/.exec(innerTag);
    const tagName = nameMatch?.[1] ?? '';

    if (!VALID_XML_NAME_REGEX.test(tagName)) {
      throw new BillerResponseParseError(
        `Invalid XML element name "${tagName}"`,
        'AQUACO_MALFORMED_XML',
      );
    }

    const node: MutableXmlNode = {
      name: tagName,
      localName: getLocalName(tagName),
      children: [],
      textParts: [],
    };

    if (stack.length === 0) {
      if (root !== null) {
        throw new BillerResponseParseError(
          'Multiple root elements in XML document',
          'AQUACO_MALFORMED_XML',
        );
      }
      root = node;
    } else {
      stack[stack.length - 1]!.children.push(node);
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0 || root === null) {
    throw new BillerResponseParseError(
      'Incomplete or unclosed XML document',
      'AQUACO_MALFORMED_XML',
    );
  }

  return freezeNode(root);
}

export function findChildByLocalName(
  parent: XmlElementNode,
  ...localNames: string[]
): XmlElementNode | null {
  const lowered = new Set(localNames.map((n) => n.toLowerCase()));
  return (
    parent.children.find((child) => lowered.has(child.localName.toLowerCase())) ??
    null
  );
}

export function findDescendantByLocalName(
  parent: XmlElementNode,
  ...localNames: string[]
): XmlElementNode | null {
  const lowered = new Set(localNames.map((n) => n.toLowerCase()));
  const queue: XmlElementNode[] = [...parent.children];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (lowered.has(current.localName.toLowerCase())) {
      return current;
    }
    queue.push(...current.children);
  }
  return null;
}

export function getChildText(
  parent: XmlElementNode,
  ...localNames: string[]
): string | null {
  const child = findChildByLocalName(parent, ...localNames);
  if (!child) {
    return null;
  }
  const trimmed = child.text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseSoapEnvelope(rawXml: string): ParsedSoapEnvelope {
  const root = parseXmlDocument(rawXml);
  if (root.localName.toLowerCase() !== 'envelope') {
    throw new BillerResponseParseError(
      `Expected SOAP Envelope root element, found <${root.name}>`,
      'AQUACO_INVALID_SOAP_ENVELOPE',
    );
  }

  const body = findChildByLocalName(root, 'Body');
  if (!body) {
    throw new BillerResponseParseError(
      'SOAP Envelope missing <Body> element',
      'AQUACO_INVALID_SOAP_ENVELOPE',
    );
  }

  const faultNode = findChildByLocalName(body, 'Fault');
  if (faultNode) {
    const faultCodeNode =
      findChildByLocalName(faultNode, 'faultcode') ??
      findDescendantByLocalName(faultNode, 'Value');
    const faultStringNode =
      findChildByLocalName(faultNode, 'faultstring') ??
      findDescendantByLocalName(faultNode, 'Text');
    const detailNode = findChildByLocalName(faultNode, 'detail', 'Detail');
    const detailCodeNode = detailNode
      ? findDescendantByLocalName(
          detailNode,
          'RejectionCode',
          'ErrorCode',
          'FaultCode',
          'Code',
        )
      : null;

    return {
      body,
      fault: {
        faultCode: faultCodeNode?.text.trim() || null,
        faultString: faultStringNode?.text.trim() || null,
        detailErrorCode: detailCodeNode?.text.trim() || null,
      },
      firstPayloadElement: null,
    };
  }

  return {
    body,
    fault: null,
    firstPayloadElement: body.children[0] ?? null,
  };
}
