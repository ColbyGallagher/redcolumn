/**
 * Which window a join (join.ts) is shown in. One at a time: another window cannot answer its
 * questions unless the person pastes a link there, which moves it to that window. A link that is
 * opened or pasted while one is being joined never takes its place.
 */
import type { JoinFlow, JoinView } from './join';
import type { JoinLinkResult } from './joinLink';

export interface JoinPage {
  send(channel: string, view: JoinView): void;
  isDestroyed(): boolean;
}

const NONE: JoinView = { step: 'none' };

export class JoinPages {
  private owner: JoinPage | null = null;
  private flow: JoinFlow;

  constructor(flow: JoinFlow) {
    this.flow = flow;
  }

  private get held(): JoinPage | null {
    return this.owner && !this.owner.isDestroyed() ? this.owner : null;
  }

  /** What `page` shows. A join with no window left is taken over by the first to ask. */
  state(page: JoinPage): JoinView {
    if (this.held && this.held !== page) return NONE;
    const view = this.flow.state();
    if (view.step !== 'none') this.owner = page;
    return view;
  }

  /** A link pasted in `page`. */
  read(page: JoinPage, text: string): JoinView {
    this.owner = page;
    return this.flow.read(text);
  }

  /** A step, which only the window showing the join can take. */
  async run(page: JoinPage, step: (flow: JoinFlow) => JoinView | Promise<JoinView>): Promise<JoinView> {
    if (this.held !== page) return NONE;
    return step(this.flow);
  }

  /** A link that was opened, to be shown in `page` unless one is being joined already. Returns the window that shows the join. */
  opened(result: JoinLinkResult, page: JoinPage): JoinPage {
    const taken = this.flow.receive(result);
    const owner = !taken && this.held ? this.held : page;
    this.owner = owner;
    owner.send('join:changed', this.flow.state());
    return owner;
  }

  /** The window has closed: what it had not finished is dropped. */
  closed(page: JoinPage): void {
    if (this.owner !== page) return;
    this.owner = null;
    if (this.flow.state().step !== 'done') this.flow.cancel();
  }
}
