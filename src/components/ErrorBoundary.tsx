import React from 'react';
import { FolioLogo } from './FolioLogo';
import { primaryBtnClass, secondaryBtnClass } from './ui';

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode; fallbackTitle?: string },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode; fallbackTitle?: string }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(): void {
    // Intentionally avoid exposing internal stack traces to end users
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-[320px] flex items-center justify-center p-6">
          <div className="bg-white border border-[#E5E0D8] rounded-xl p-8 max-w-md w-full text-center space-y-4">
            <div className="flex justify-center">
              <FolioLogo size="sm" />
            </div>
            <h2 className="font-display text-lg font-semibold text-[#1F2421]">
              {this.props.fallbackTitle || 'Something interrupted this view'}
            </h2>
            <p className="text-sm text-[#5C6268] leading-relaxed">
              Your business records remain safely stored. Try reloading this section or returning to
              the workspace overview.
            </p>
            <div className="flex items-center justify-center gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false })}
                className={primaryBtnClass}
              >
                Retry View
              </button>
              <a href="/app/overview" className={secondaryBtnClass}>
                Back to Overview
              </a>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
