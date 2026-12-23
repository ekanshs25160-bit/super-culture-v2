import React from 'react';
import { Loader2 } from 'lucide-react';

/**
 * Container-query class maps kept as static literal strings so Tailwind CSS v4
 * detects and generates every variant at build time.
 */
export const ADAPTIVE_VARIANTS = {
  primary:
    'bg-[#1ED760] hover:bg-[#22e868] text-[#0B0B0C] font-semibold shadow-md border border-transparent',
  secondary:
    'bg-white/10 hover:bg-white/20 text-[#F4F4F2] border border-white/15 font-medium',
  ghost:
    'bg-white/5 hover:bg-white/10 text-[#F4F4F2] border border-white/10 font-medium',
  danger:
    'bg-white/5 hover:bg-red-500/20 text-[#8A8A8E] hover:text-red-400 border border-white/10 hover:border-red-500/30 font-medium',
};

export const ADAPTIVE_EXPAND_CLASSES = {
  '@sm': {
    fullText: 'hidden @sm:inline',
    shortText: 'inline @sm:hidden',
    shortTextCollapseXs: 'hidden @xs:inline @sm:hidden',
    iconOnlyPad: 'px-2.5 @sm:px-3.5 @sm:gap-1.5',
    shortPad: 'px-3 gap-1.5 @sm:px-3.5',
    shortCollapseXsPad: 'px-2.5 @xs:px-3 @xs:gap-1.5 @sm:px-3.5',
  },
  '@md': {
    fullText: 'hidden @md:inline',
    shortText: 'inline @md:hidden',
    shortTextCollapseXs: 'hidden @xs:inline @md:hidden',
    iconOnlyPad: 'px-2.5 @md:px-3.5 @md:gap-1.5',
    shortPad: 'px-3 gap-1.5 @md:px-3.5',
    shortCollapseXsPad: 'px-2.5 @xs:px-3 @xs:gap-1.5 @md:px-3.5',
  },
  '@lg': {
    fullText: 'hidden @lg:inline',
    shortText: 'inline @lg:hidden',
    shortTextCollapseXs: 'hidden @xs:inline @lg:hidden',
    iconOnlyPad: 'px-2.5 @lg:px-3.5 @lg:gap-1.5',
    shortPad: 'px-3 gap-1.5 @lg:px-3.5',
    shortCollapseXsPad: 'px-2.5 @xs:px-3 @xs:gap-1.5 @lg:px-3.5',
  },
};

/**
 * AdaptiveButton
 * Container-aware pill button that collapses to icon-only (or a crisp shortLabel)
 * when its nearest `@container` ancestor shrinks, while always keeping
 * >= 36px touch targets, `aria-label`, and `title` tooltip intact.
 */
export default function AdaptiveButton({
  icon: Icon,
  label,
  shortLabel,
  expandAt = '@md',
  collapseShortAt,
  variant = 'secondary',
  iconClassName = '',
  className = '',
  disabled = false,
  loading = false,
  title,
  ariaLabel,
  onClick,
  type = 'button',
  ...rest
}) {
  const bp = ADAPTIVE_EXPAND_CLASSES[expandAt] || ADAPTIVE_EXPAND_CLASSES['@md'];
  const variantClasses = ADAPTIVE_VARIANTS[variant] || ADAPTIVE_VARIANTS.secondary;
  const hasShort = Boolean(shortLabel);
  const collapseShort = hasShort && collapseShortAt === '@xs';

  const padClasses = hasShort
    ? collapseShort
      ? bp.shortCollapseXsPad
      : bp.shortPad
    : bp.iconOnlyPad;

  const shortTextClasses = collapseShort ? bp.shortTextCollapseXs : bp.shortText;
  const resolvedAriaLabel = ariaLabel || label;
  const resolvedTitle = title || label;

  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || loading}
      title={resolvedTitle}
      aria-label={resolvedAriaLabel}
      aria-busy={loading || undefined}
      className={`sc-pill shrink-0 whitespace-nowrap inline-flex items-center justify-center min-w-[36px] min-h-[36px] py-1.5 text-xs transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${padClasses} ${variantClasses} ${className}`}
      {...rest}
    >
      {loading ? (
        <Loader2
          className={`w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 animate-spin ${iconClassName}`}
          aria-hidden="true"
        />
      ) : Icon ? (
        <Icon
          className={`w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 ${iconClassName}`}
          aria-hidden="true"
        />
      ) : null}

      {hasShort && <span className={shortTextClasses}>{shortLabel}</span>}
      <span className={bp.fullText}>{label}</span>
    </button>
  );
}
