using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace AgentLink;

// The local screen endpoint must accept control only from the gateway that
// checked the paired phone's scope, including when admin clicks are enabled.
internal static class GatewayPeer
{
    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort,
        int family, int tableClass, uint reserved);

    internal static bool Matches(Socket accepted, int gatewayPid)
    {
        if (gatewayPid <= 0 || accepted.RemoteEndPoint is not IPEndPoint peer ||
            accepted.LocalEndPoint is not IPEndPoint local || !peer.Address.Equals(IPAddress.Loopback) ||
            !local.Address.Equals(IPAddress.Loopback)) return false;
        const int ipv4 = 2, ownerPidConnections = 4, rowSize = 24;
        int size = 0;
        for (int attempt = 0; attempt < 3; ++attempt)
        {
            if (size < 0 || size > 16 * 1024 * 1024) return false;
            var table = size == 0 ? IntPtr.Zero : Marshal.AllocHGlobal(size);
            try
            {
                uint error = GetExtendedTcpTable(table, ref size, false, ipv4, ownerPidConnections, 0);
                if (error == 122) continue;
                if (error != 0 || table == IntPtr.Zero || size < 4) return false;
                int count = Marshal.ReadInt32(table);
                if (count > (size - 4) / rowSize) return false;
                int loopback = BitConverter.ToInt32(IPAddress.Loopback.GetAddressBytes());
                for (int i = 0; i < count; i++)
                {
                    var row = table + 4 + i * rowSize;
                    int Port(int offset) => (ushort)IPAddress.NetworkToHostOrder(Marshal.ReadInt16(row, offset));
                    if (Marshal.ReadInt32(row, 20) == gatewayPid && Marshal.ReadInt32(row, 4) == loopback &&
                        Marshal.ReadInt32(row, 12) == loopback && Port(8) == peer.Port && Port(16) == local.Port)
                        return true;
                }
                return false;
            }
            finally { Marshal.FreeHGlobal(table); }
        }
        return false;
    }
}
