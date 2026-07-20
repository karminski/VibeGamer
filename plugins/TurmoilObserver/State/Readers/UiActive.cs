using UnityEngine;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class UiActive
    {
        internal static bool IsActive(Component component)
        {
            return component != null && component.gameObject.activeInHierarchy;
        }

        internal static bool IsActive(GameObject go)
        {
            return go != null && go.activeInHierarchy;
        }
    }
}
