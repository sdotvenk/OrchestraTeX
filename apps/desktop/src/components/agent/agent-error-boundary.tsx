"use client";

import { WarningCircle } from "@phosphor-icons/react";
import { Component, type ErrorInfo, type ReactNode } from "react";

interface AgentErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface AgentErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class AgentErrorBoundary extends Component<
  AgentErrorBoundaryProps,
  AgentErrorBoundaryState
> {
  constructor(props: AgentErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): AgentErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "Unexpected error in Agent panel",
    };
  }

  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo) {
    // Error captured cleanly by UI state
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div className="h-full w-full flex flex-col items-center justify-center p-4 bg-background text-center space-y-3">
          <WarningCircle className="size-7 text-error" aria-hidden="true" />
          <div className="space-y-1">
            <p role="alert" className="text-sm font-semibold">
              Chat couldn’t load
            </p>
            <details className="text-xs text-muted">
              <summary className="cursor-pointer">Error details</summary>
              <p className="max-w-xs wrap-anywhere">{this.state.message}</p>
            </details>
          </div>
          <button
            type="button"
            onClick={() => {
              this.setState({ hasError: false, message: "" });
              this.props.onReset?.();
            }}
            className="btn btn-secondary btn-sm"
          >
            Retry
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
