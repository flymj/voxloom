/** Trusted managed execution proved a timeout, closed process, and still-valid authority. */
export class TwinStartupTimeout extends Error {
  constructor(){super('twin_startup_timeout');this.name='TwinStartupTimeout';}
}
