import React from 'react';

interface FolioLogoProps {
  /** 'dark' renders for light backgrounds; 'light' renders seamlessly on dark backgrounds. */
  variant?: 'dark' | 'light';
  /** Compact square tile for collapsed sidebars, mobile marks, and subtle emblems. */
  compact?: boolean;
  /** Responsive size presets that preserve the exact original logo proportions. */
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const COMPACT_SIZE_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-7 w-7 rounded-md',
  md: 'h-8 w-8 rounded-lg',
  lg: 'h-11 w-11 rounded-xl',
};

const WORDMARK_LIGHT_BG_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-7 px-1.5 py-0.5 rounded-md',
  md: 'h-8 sm:h-9 px-2 py-0.5 rounded-lg',
  lg: 'h-11 sm:h-12 px-2.5 py-1 rounded-xl',
};

const WORDMARK_DARK_BG_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-7',
  md: 'h-9 sm:h-10',
  lg: 'h-11 sm:h-12',
};

export function FolioLogo({
  variant = 'dark',
  compact = false,
  size = 'md',
  className = '',
}: FolioLogoProps) {
  if (compact) {
    return (
      <span
        className={`inline-flex items-center justify-center shrink-0 select-none overflow-hidden bg-black ${
          variant === 'dark' ? 'ring-1 ring-[#1F2421]/12' : 'ring-1 ring-white/15'
        } ${COMPACT_SIZE_CLASSES[size]} ${className}`}
      >
        <img
          src="/brand/folio-icon-192.png"
          alt="Folio"
          width={192}
          height={192}
          decoding="async"
          className="h-full w-full object-contain block"
        />
      </span>
    );
  }

  // On dark surfaces: transparent-background official artwork blends seamlessly with zero box
  if (variant === 'light') {
    return (
      <span className={`inline-flex items-center shrink-0 select-none ${className}`}>
        <img
          src="/brand/folio-logo-dark-bg-sm.png"
          alt="Folio"
          width={520}
          height={280}
          decoding="async"
          className={`w-auto object-contain block ${WORDMARK_DARK_BG_CLASSES[size]}`}
        />
      </span>
    );
  }

  // On light surfaces: crisp rounded dark emblem preserves exact original white typography & blue gradients
  return (
    <span
      className={`inline-flex items-center justify-center shrink-0 select-none overflow-hidden bg-black ring-1 ring-[#1F2421]/12 ${WORDMARK_LIGHT_BG_CLASSES[size]} ${className}`}
    >
      <img
        src="/brand/folio-logo-badge-sm.png"
        alt="Folio"
        width={520}
        height={280}
        decoding="async"
        className="h-full w-auto object-contain block"
      />
    </span>
  );
}

export function FolioAttribution({ variant = 'dark' }: { variant?: 'dark' | 'light' }) {
  return (
    <p
      className={`text-[11px] tracking-[0.08em] font-medium ${
        variant === 'light' ? 'text-[#9DA39E]' : 'text-[#6A706C]'
      }`}
    >
      POWERED BY MOHAMMED HASSAN
    </p>
  );
}
