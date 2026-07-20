namespace VibeGamer.Turmoil.Observer.Record
{
    /// <summary>
    /// Main-thread flag: while agent/scenario executes Level APIs, player recorder skips events.
    /// </summary>
    public static class AgentActionGuard
    {
        private static int _depth;

        public static bool IsActive => _depth > 0;

        public static void Enter()
        {
            _depth++;
        }

        public static void Exit()
        {
            if (_depth > 0)
            {
                _depth--;
            }
        }

        public sealed class Scope : System.IDisposable
        {
            public Scope()
            {
                Enter();
            }

            public void Dispose()
            {
                Exit();
            }
        }
    }
}
