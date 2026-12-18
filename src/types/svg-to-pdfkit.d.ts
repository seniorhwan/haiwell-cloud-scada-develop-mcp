declare module 'svg-to-pdfkit' {
  import type PDFKit from 'pdfkit';

  interface SVGtoPDFOptions {
    width?: number;
    height?: number;
    preserveAspectRatio?: string;
    useCSS?: boolean;
    fontCallback?: (family: string, bold: boolean, italic: boolean, fontOptions: unknown) => string;
    imageCallback?: (link: string) => unknown;
    colorCallback?: (rawColor: unknown, opacity: number) => unknown;
    warningCallback?: (str: string) => void;
    assumePt?: boolean;
    precision?: number;
  }

  function SVGtoPDF(
    doc: PDFKit.PDFDocument,
    svg: string,
    x?: number,
    y?: number,
    options?: SVGtoPDFOptions
  ): void;

  export default SVGtoPDF;
}
