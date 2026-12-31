using System.Buffers.Binary;

namespace AgentLink;

internal sealed record ScreenSample(long Id, byte[] Sps, byte[] Pps, byte[] Bytes)
{
    // Media Foundation emits Annex B. The phone expects AVCC with out-of-band
    // parameter sets only on random access frames (some GPUs repeat PPS).
    internal static ScreenSample Parse(long id, ReadOnlySpan<byte> input)
    {
        using var payload = new MemoryStream();
        byte[] sps = [], pps = [];
        bool key = false, picture = false;
        Span<byte> length = stackalloc byte[4];
        ReadOnlySpan<byte> prefix = [0, 0, 1];
        int start = input.IndexOf(prefix);
        while (start >= 0)
        {
            input = input[(start + 3)..];
            start = input.IndexOf(prefix);
            var nal = (start < 0 ? input : input[..start]).TrimEnd((byte)0);
            if (nal.IsEmpty) throw new InvalidDataException();
            switch (nal[0] & 31)
            {
                case 7: sps = nal.ToArray(); continue;
                case 8: pps = nal.ToArray(); continue;
                case 5: key = true; picture = true; break;
                case 1: picture = true; break;
                default: continue;
            }
            BinaryPrimitives.WriteInt32BigEndian(length, nal.Length);
            payload.Write(length);
            payload.Write(nal);
        }
        if (!picture || payload.Length > 850_000 ||
            key && (sps.Length is 0 or > 1024 || pps.Length is 0 or > 1024))
            throw new InvalidDataException();
        return new(id, key ? sps : [], key ? pps : [], payload.ToArray());
    }

    // Fixed h264-v1 binary property list. Object 0 is the array, 1..4 the
    // field names. Each frame adds a dictionary, a UInt64 and three blobs.
    internal static byte[] Pack(IReadOnlyList<ScreenSample> frames)
    {
        if (frames.Count > 12) throw new InvalidDataException();
        using var stream = new MemoryStream();
        var offsets = new List<int>();
        void Object(byte tag)
        {
            offsets.Add((int)stream.Position);
            stream.WriteByte(tag);
        }
        void Number(long value, int count)
        {
            Span<byte> bytes = stackalloc byte[8];
            BinaryPrimitives.WriteInt64BigEndian(bytes, value);
            stream.Write(bytes[(8 - count)..]);
        }
        void Blob(byte[] bytes)
        {
            Object(0x4f);
            stream.WriteByte(0x12);
            Number(bytes.Length, 4);
            stream.Write(bytes);
        }
        stream.Write("bplist00"u8);
        Object((byte)(0xa0 | frames.Count));
        for (int i = 0; i < frames.Count; i++) stream.WriteByte((byte)(5 + 5 * i));
        Object(0x52); stream.Write("id"u8);
        Object(0x53); stream.Write("sps"u8);
        Object(0x53); stream.Write("pps"u8);
        Object(0x55); stream.Write("bytes"u8);
        foreach (var frame in frames)
        {
            Object(0xd4);
            stream.Write([1, 2, 3, 4]);
            for (int i = 0; i < 4; i++) stream.WriteByte((byte)(offsets.Count + i));
            Object(0x13);
            Number(frame.Id, 8);
            Blob(frame.Sps);
            Blob(frame.Pps);
            Blob(frame.Bytes);
        }
        long table = stream.Position;
        foreach (var offset in offsets) Number(offset, 4);
        Number(0x0401, 8); // six reserved bytes, offset width, reference width
        Number(offsets.Count, 8);
        Number(0, 8);
        Number(table, 8);
        if (stream.Length > 900_000) throw new InvalidDataException();
        return stream.ToArray();
    }
}
