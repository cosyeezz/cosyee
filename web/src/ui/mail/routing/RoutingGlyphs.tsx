import type { ReactNode, SVGProps } from 'react';

interface GlyphProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  size?: number;
  title?: string;
  children: ReactNode;
}

function Glyph({ size = 20, title, children, ...rest }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
      {...rest}
    >
      {title && <title>{title}</title>}
      {children}
    </svg>
  );
}

export function MailMark(props: Omit<GlyphProps, 'children'>) {
  return (
    <Glyph {...props}>
      <rect x="3" y="5.5" width="18" height="13" rx="3" />
      <path d="m4 8 8 5 8-5" />
    </Glyph>
  );
}

export function DomainMark(props: Omit<GlyphProps, 'children'>) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.3 3.7 5.1 3.7 8.5S14.4 18.2 12 20.5C9.6 18.2 8.3 15.4 8.3 12S9.6 5.8 12 3.5Z" />
    </Glyph>
  );
}

export function AliasMark(props: Omit<GlyphProps, 'children'>) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="3.1" />
      <path d="M15.1 9.1v4.7a2.1 2.1 0 0 0 4.2 0V12a7.5 7.5 0 1 0-2.4 5.5" />
    </Glyph>
  );
}

export function ForwardMark(props: Omit<GlyphProps, 'children'>) {
  return (
    <Glyph {...props}>
      <path d="M3.5 7.5h13M13 4l3.5 3.5L13 11M20.5 16.5h-13M11 13l-3.5 3.5L11 20" />
    </Glyph>
  );
}

export function InboxMark(props: Omit<GlyphProps, 'children'>) {
  return (
    <Glyph {...props}>
      <path d="m4 13.5 2.2-7A2 2 0 0 1 8.1 5h7.8a2 2 0 0 1 1.9 1.5l2.2 7M4 13.5h4.2l1.2 2.5h5.2l1.2-2.5H20" />
      <path d="M5 13.5v3.8a2.2 2.2 0 0 0 2.2 2.2h9.6a2.2 2.2 0 0 0 2.2-2.2v-3.8" />
    </Glyph>
  );
}

export function FlowArrow() {
  return (
    <svg className="cz-routing__flow-arrow" width="22" height="12" viewBox="0 0 22 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M2 6h17" strokeDasharray="3 3" />
      <path d="m15.5 2.5 3.5 3.5-3.5 3.5" />
    </svg>
  );
}
