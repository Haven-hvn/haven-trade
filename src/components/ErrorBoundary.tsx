import { Component, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Last-resort boundary: a render crash shows this instead of a blank page. */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: 24, fontFamily: "Tahoma, sans-serif", fontSize: 13 }}>
        <h2 style={{ fontSize: 16, marginTop: 0 }}>Something went wrong opening Trade.</h2>
        <p>Something went wrong while opening it. Reloading usually fixes it — your wallet and unlocks are saved separately and will not be lost.</p>
        <p style={{ fontFamily: "monospace", fontSize: 11, wordBreak: 'break-word' }}>{this.state.error.message}</p>
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
