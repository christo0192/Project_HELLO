/**
 * The Fly apps whose machines the worker orchestration starts and stops. They stand alone because the runtime
 * and the browser service both need them, and importing them from each other made a circle.
 */
export const PHONE_FLY_APP = 'project-hello-phone-voice';
export const BROWSER_FLY_APP = 'project-hello-voice';
