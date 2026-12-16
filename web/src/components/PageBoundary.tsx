import { Component, type ReactNode } from 'react';
import { Alert, Button } from './ui';

export class PageBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="mx-auto max-w-lg p-4">
        <Alert site="boundary" recovery={<Button onClick={() => location.reload()}>Reload</Button>}>
          This page couldn’t load
        </Alert>
      </main>
    );
  }
}
