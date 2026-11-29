"use client";

import { WarningIcon } from "@phosphor-icons/react";
import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = {
  children: ReactNode;
  onReset?: () => void;
};

type State = {
  hasError: boolean;
  error: Error | null;
};

export class EditorErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("Editor Component Error:", error, errorInfo);
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null });
    this.props.onReset?.();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="h-full flex flex-col items-center justify-center p-6 text-center">
          <WarningIcon className="mb-2 size-6 text-muted" aria-hidden="true" />
          <h3 className="mb-3 text-sm font-medium text-foreground">Editor couldn’t load</h3>
          <button type="button" onClick={this.handleReset} className="btn btn-secondary btn-sm">
            Retry
          </button>
          {this.state.error && (
            <details className="mt-3 max-w-full text-xs text-muted">
              <summary>Error details</summary>
              <p className="mt-1 wrap-anywhere">{this.state.error.message}</p>
            </details>
          )}
        </div>
      );
    }

    return this.props.children;
  }
}
