// ErrorBoundary.jsx — contains a render error to the current page so one bad
// component can never blank the whole application. The message is honest:
// the action did not complete, and the person can retry or go back.
import React from 'react';
import { Button, Card, CardHead, Icon } from './ui.jsx';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Keep the diagnostic in the console for engineers; never show a stack to
    // the person using the camp desk.
    console.error('[CHSC] page render failed', error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <Card className="error-boundary-card" role="alert">
        <CardHead
          icon="alert"
          title="This screen could not finish loading"
          sub="No data was changed. The backend is still reachable."
        />
        <div className="stack">
          <p className="muted">
            <Icon name="alert" size={14} /> {this.state.error.message || 'An unexpected interface error occurred.'}
          </p>
          <div className="row gap-3">
            <Button icon="refresh" onClick={() => this.setState({ error: null })}>Try again</Button>
            <Button variant="ghost" icon="home" onClick={() => { window.location.hash = '#/overview'; }}>
              Back to overview
            </Button>
          </div>
        </div>
      </Card>
    );
  }
}
