export default {
  async execute(ctx) {
    ctx.waitUntil((async () => {
      const result = await ctx.platform.llm.complete('sum');
      ctx.waitUntil(ctx.platform.eventBus.publish('transient.agents.session.test', result.content));
    })());
    return { status: 'started' };
  },
};
