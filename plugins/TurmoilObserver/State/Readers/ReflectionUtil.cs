using System;
using System.Linq;
using System.Reflection;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class ReflectionUtil
    {
        private const BindingFlags InstanceFlags =
            BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;

        internal static T GetMemberValue<T>(object obj, string name) where T : class
        {
            if (obj == null)
            {
                return null;
            }

            var flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
            var type = obj.GetType();
            var prop = type.GetProperty(name, flags);
            if (prop != null)
            {
                var value = prop.GetValue(obj, null);
                if (value is T typed)
                {
                    return typed;
                }
            }

            var field = type.GetField(name, flags);
            if (field != null)
            {
                var value = field.GetValue(obj);
                if (value is T typed)
                {
                    return typed;
                }
            }

            field = type.GetField("<" + name + ">k__BackingField", flags);
            if (field != null)
            {
                var value = field.GetValue(obj);
                if (value is T typed)
                {
                    return typed;
                }
            }

            return null;
        }

        internal static int GetPrivatePropertyOrFieldInt(object obj, string name)
        {
            if (obj == null)
            {
                return -1;
            }

            var flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
            var prop = obj.GetType().GetProperty(name, flags);
            if (prop != null && prop.PropertyType == typeof(int))
            {
                return (int)prop.GetValue(obj, null);
            }

            var field = obj.GetType().GetField(name, flags);
            if (field != null && field.FieldType == typeof(int))
            {
                return (int)field.GetValue(obj);
            }

            // Auto-property backing field
            field = obj.GetType().GetField("<" + name + ">k__BackingField", flags);
            if (field != null && field.FieldType == typeof(int))
            {
                return (int)field.GetValue(obj);
            }

            return -1;
        }

        internal static T GetPrivateField<T>(object obj, string name)
        {
            if (obj == null)
            {
                return default(T);
            }

            var flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
            var field = obj.GetType().GetField(name, flags);
            if (field == null)
            {
                return default(T);
            }

            var value = field.GetValue(obj);
            if (value is T typed)
            {
                return typed;
            }

            return default(T);
        }

        internal static string FormatEx(Exception ex)
        {
            return ex.GetType().Name + ": " + ex.Message;
        }

        internal static bool SetPrivateField(object obj, string name, object value)
        {
            if (obj == null || string.IsNullOrEmpty(name))
            {
                return false;
            }

            var field = obj.GetType().GetField(name, InstanceFlags);
            if (field == null)
            {
                return false;
            }

            field.SetValue(obj, value);
            return true;
        }

        internal static bool SetProperty(object obj, string name, object value)
        {
            if (obj == null || string.IsNullOrEmpty(name))
            {
                return false;
            }

            var prop = obj.GetType().GetProperty(name, InstanceFlags);
            if (prop == null || !prop.CanWrite)
            {
                return false;
            }

            prop.SetValue(obj, value, null);
            return true;
        }

        internal static object InvokeMethod(object obj, string name, params object[] args)
        {
            if (obj == null || string.IsNullOrEmpty(name))
            {
                return null;
            }

            args = args ?? Array.Empty<object>();
            var type = obj.GetType();
            MethodInfo method = null;

            if (args.Length == 0)
            {
                method = type.GetMethod(name, InstanceFlags, null, Type.EmptyTypes, null);
            }
            else
            {
                var argTypes = args.Select(a => a == null ? typeof(object) : a.GetType()).ToArray();
                method = type.GetMethod(name, InstanceFlags, null, argTypes, null);
            }

            if (method == null)
            {
                method = type.GetMethods(InstanceFlags)
                    .FirstOrDefault(m => m.Name == name && m.GetParameters().Length == args.Length);
            }

            if (method == null)
            {
                throw new MissingMethodException(type.FullName, name);
            }

            return method.Invoke(obj, args);
        }

        internal static bool TryInvokeMethod(object obj, string name, out object returnValue, params object[] args)
        {
            returnValue = null;
            try
            {
                returnValue = InvokeMethod(obj, name, args);
                return true;
            }
            catch
            {
                return false;
            }
        }
    }
}
